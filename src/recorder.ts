import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import type { CaptureEvent, RequestRecord, Source, Via } from "./types.ts";

/** A call that starts this soon after the last response is probably left over from it. */
export const AFTER_RESPONSE_MS = 250;
/** A request is complete when nothing it caused has been running for this long. */
export const SETTLE_MS = 50;
const SETTLE_LIMIT_MS = 2_000;
const MAX_EVENTS = 5_000;
const MAX_UNATTRIBUTED = 500;
const MAX_TEXT = 20_000;
/** Shorter ids could appear in a comment by accident. */
const MIN_ID_LENGTH = 8;

export interface NewEvent {
  source: Source;
  text: string;
  shape: string;
  params?: string[];
  fault?: string;
  /** SQL comments or header values that may carry a trace id or a request id. */
  hints?: string[];
  /** When the call really began, if that was before now. */
  start?: number;
  /** The request that owns the open transaction on the same connection. */
  transactionOwner?: number | null;
}

export interface EventResult {
  rows?: number;
  bytes?: number;
  result?: string;
  error?: string;
}

interface Tracked {
  record: RequestRecord;
  requestId: string | null;
  pending: number;
  /** When it started or when its latest call finished. */
  lastActivity: number;
  active: boolean;
}

interface Attribution {
  requestId: number | null;
  via: Via | null;
  candidates: number;
}

interface RecorderEvents {
  /** Something visible changed. */
  change: [];
  /** The response is finished and so are the calls it caused. */
  settled: [RequestRecord];
}

/**
 * Most handlers wait for one call before they start the next, and connection pools serve callers in
 * turn. So the best guess is a request that is not waiting for anything, and of those the one whose
 * last call finished longest ago. With many overlapping requests it is wrong more often than right.
 */
function mostLikely(pool: Tracked[]): Tracked | undefined {
  const idle = pool.filter((tracked) => tracked.pending === 0);
  return (idle.length > 0 ? idle : pool).reduce<Tracked | undefined>(
    (best, next) =>
      best && best.lastActivity <= next.lastActivity ? best : next,
    undefined,
  );
}

const NOBODY: Attribution = { requestId: null, via: null, candidates: 0 };

export class Recorder extends EventEmitter<RecorderEvents> {
  readonly #keep: number;
  readonly #origin = performance.now();
  #requests = new Map<number, Tracked>();
  #active = new Set<Tracked>();
  #lastFinished: { tracked: Tracked; at: number } | null = null;
  #unattributed: CaptureEvent[] = [];
  #lastSocketActivity = Number.NEGATIVE_INFINITY;
  #nextRequest = 1;
  #nextEvent = 1;

  constructor(keep = 500) {
    super();
    this.#keep = keep;
  }

  now(): number {
    return performance.now() - this.#origin;
  }

  requests(): RequestRecord[] {
    return [...this.#requests.values()].map(({ record }) => record);
  }

  request(id: number): RequestRecord | undefined {
    return this.#requests.get(id)?.record;
  }

  unattributed(): CaptureEvent[] {
    return this.#unattributed;
  }

  clear(): void {
    for (const [id, tracked] of this.#requests)
      if (!tracked.active) this.#requests.delete(id);
    this.#unattributed = [];
    this.emit("change");
  }

  beginRequest(input: {
    method: string;
    url: string;
    traceId: string;
    requestId?: string | null;
    exclusive?: boolean;
    queued?: number;
  }): RequestRecord {
    const record: RequestRecord = {
      id: this.#nextRequest++,
      method: input.method,
      url: input.url,
      traceId: input.traceId,
      startedAt: new Date().toISOString(),
      start: this.now(),
      queued: input.queued ?? 0,
      firstByte: null,
      duration: null,
      status: null,
      bytes: 0,
      exclusive: input.exclusive ?? false,
      events: [],
      dropped: 0,
    };
    const tracked: Tracked = {
      record,
      requestId: input.requestId ?? null,
      pending: 0,
      lastActivity: record.start,
      active: true,
    };
    // Overlapping requests can no longer be told apart by time, for as long as they live.
    if (this.#active.size > 0) {
      record.exclusive = false;
      for (const other of this.#active) other.record.exclusive = false;
    }
    this.#requests.set(record.id, tracked);
    this.#active.add(tracked);
    this.#trim();
    this.emit("change");
    return record;
  }

  firstByte(record: RequestRecord, status: number): void {
    record.status = status;
    record.firstByte = this.now() - record.start;
    this.emit("change");
  }

  /** Marks the response as finished. Resolves once the calls it caused are finished too. */
  endRequest(record: RequestRecord, error?: string): Promise<void> {
    const tracked = this.#requests.get(record.id);
    if (!tracked?.active) return Promise.resolve();
    record.duration = this.now() - record.start;
    if (error !== undefined) record.error = error;
    tracked.active = false;
    this.#active.delete(tracked);
    this.#lastFinished = { tracked, at: this.now() };
    this.emit("change");
    return this.#settle(tracked);
  }

  /** The app received data over an open WebSocket, which can cause calls of its own. */
  noteSocketActivity(): void {
    this.#lastSocketActivity = this.now();
  }

  beginEvent(input: NewEvent): CaptureEvent {
    const { requestId, via, candidates } = this.#attribute(input);
    const event: CaptureEvent = {
      id: this.#nextEvent++,
      source: input.source,
      text:
        input.text.length > MAX_TEXT
          ? `${input.text.slice(0, MAX_TEXT)}...`
          : input.text,
      shape:
        input.shape.length > MAX_TEXT
          ? `${input.shape.slice(0, MAX_TEXT)}...`
          : input.shape,
      start: input.start ?? this.now(),
      duration: null,
      requestId,
      confidence:
        via === null
          ? null
          : via === "trace" || via === "serial"
            ? "exact"
            : "probable",
      via,
      candidates,
    };
    if (input.params) event.params = input.params;
    if (input.fault) event.fault = input.fault;
    const owner =
      requestId === null ? undefined : this.#requests.get(requestId);
    if (owner) {
      owner.pending++;
      if (owner.record.events.length < MAX_EVENTS)
        owner.record.events.push(event);
      else owner.record.dropped++;
    } else {
      this.#unattributed.push(event);
      if (this.#unattributed.length > MAX_UNATTRIBUTED)
        this.#unattributed.shift();
    }
    this.emit("change");
    return event;
  }

  endEvent(
    event: CaptureEvent,
    result: EventResult = {},
    at = this.now(),
  ): void {
    if (event.duration !== null) return;
    event.duration = Math.max(0, at - event.start);
    Object.assign(event, result);
    const owner =
      event.requestId === null
        ? undefined
        : this.#requests.get(event.requestId);
    if (owner) {
      owner.pending--;
      owner.lastActivity = this.now();
    }
    this.emit("change");
  }

  isActive(requestId: number): boolean {
    return this.#requests.get(requestId)?.active ?? false;
  }

  #attribute(input: NewEvent): Attribution {
    const traced = this.#traced(input.hints ?? []);
    if (traced.length === 1) {
      return {
        requestId: (traced[0] as Tracked).record.id,
        via: "trace",
        candidates: 1,
      };
    }
    // Several requests can share one trace id; then the id only narrows the choice.
    const pool =
      traced.length > 1
        ? traced.filter((tracked) => tracked.active)
        : [...this.#active];

    const only = this.#active.size === 1 ? pool[0] : undefined;
    if (
      only?.record.exclusive &&
      this.#lastSocketActivity < only.record.start
    ) {
      return { requestId: only.record.id, via: "serial", candidates: 1 };
    }
    const owner = pool.find(
      (tracked) => tracked.record.id === input.transactionOwner,
    );
    if (owner) {
      return {
        requestId: owner.record.id,
        via: "transaction",
        candidates: pool.length,
      };
    }
    const guess = mostLikely(pool);
    if (guess)
      return {
        requestId: guess.record.id,
        via: "window",
        candidates: pool.length,
      };

    const last = this.#lastFinished;
    if (
      last &&
      this.now() - last.at <= AFTER_RESPONSE_MS &&
      this.#requests.has(last.tracked.record.id)
    ) {
      return {
        requestId: last.tracked.record.id,
        via: "after-response",
        candidates: 1,
      };
    }
    return NOBODY;
  }

  #traced(hints: string[]): Tracked[] {
    if (hints.length === 0) return [];
    const carries = (id: string | null) =>
      id !== null &&
      id.length >= MIN_ID_LENGTH &&
      hints.some((hint) => hint.includes(id));
    return [...this.#requests.values()].filter(
      ({ record, requestId }) => carries(record.traceId) || carries(requestId),
    );
  }

  #settle(tracked: Tracked): Promise<void> {
    const started = this.now();
    return new Promise((resolve) => {
      const check = () => {
        if (tracked.pending > 0 && this.now() - started < SETTLE_LIMIT_MS) {
          setTimeout(check, SETTLE_MS);
          return;
        }
        this.emit("settled", tracked.record);
        resolve();
      };
      setTimeout(check, SETTLE_MS);
    });
  }

  #trim(): void {
    for (const [id, tracked] of this.#requests) {
      if (this.#requests.size <= this.#keep) return;
      if (!tracked.active) this.#requests.delete(id);
    }
  }
}
