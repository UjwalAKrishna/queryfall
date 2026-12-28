import type { Fault, FaultRules } from "../faults.ts";
import type { Recorder } from "../recorder.ts";
import { scanSql } from "../shape.ts";
import type { CaptureEvent } from "../types.ts";
import {
  cstring,
  describeValues,
  errorResponse,
  type Frame,
  message,
  parseBind,
  parseError,
  parseParameterTypes,
  parseParse,
  rowsOf,
} from "./protocol.ts";

export const INJECTED_MESSAGE = "failed on purpose by a queryfall fault rule";
const INJECTED_CODE = "XX000";

interface Statement {
  sql: string;
  types: number[];
}

interface Portal {
  statement: Statement;
  params: string[];
}

/** Something the client asked for that the server has not answered yet. */
interface Expected {
  kind: "query" | "parse" | "bind" | "describe" | "execute" | "close" | "sync";
  statement?: Statement;
  event?: CaptureEvent;
  injected?: boolean;
  /** When the client asked for it. */
  start: number;
  rows: number;
  bytes: number;
}

export interface Step {
  /** What to send on in place of the received bytes. */
  raw: Buffer;
  /** Milliseconds to hold this message (and everything behind it) back. */
  delay: number;
}

export interface SessionOptions {
  recorder: Recorder;
  faults: FaultRules;
  keepValues: boolean;
}

/** Follows one Postgres connection and works out when each statement starts and ends. */
export class PgSession {
  readonly #options: SessionOptions;
  #statements = new Map<string, Statement>();
  #portals = new Map<string, Portal>();
  #expected: Expected[] = [];
  #ready = false;
  #inTransaction = false;
  #owner: number | null = null;
  /** After an error the server ignores everything up to the next Sync. */
  #skipping = false;
  #copyingIn = false;

  constructor(options: SessionOptions) {
    this.#options = options;
  }

  fromClient(frame: Frame): Step {
    const { type, body, raw } = frame;
    const step: Step = { raw, delay: 0 };
    if (type === null) return step;
    if (this.#copyingIn) {
      // The server ignores Sync and Flush until the copy ends.
      if (type === "c" || type === "f") this.#copyingIn = false;
      return step;
    }
    if (this.#skipping) {
      if (type === "S") {
        this.#skipping = false;
        this.#expect("sync");
      }
      return step;
    }
    switch (type) {
      case "Q": {
        const fault = this.#start("query", cstring(body));
        if (fault?.fail) step.raw = message("Q", "queryfall injected fault");
        step.delay = fault?.delay ?? 0;
        break;
      }
      case "P": {
        const { name, sql, types } = parseParse(body);
        const statement = { sql, types };
        this.#statements.set(name, statement);
        this.#expect("parse").statement = statement;
        break;
      }
      case "B": {
        const bind = parseBind(body);
        const statement = this.#statements.get(bind.statement) ?? {
          sql: "",
          types: [],
        };
        const params = describeValues(bind, statement.types);
        this.#portals.set(bind.portal, { statement, params });
        this.#expect("bind").statement = statement;
        break;
      }
      case "D": {
        const name = cstring(body.subarray(1));
        const statement =
          body[0] === 0x53
            ? this.#statements.get(name)
            : this.#portals.get(name)?.statement;
        const expected = this.#expect("describe");
        if (statement) expected.statement = statement;
        break;
      }
      case "E": {
        const portal = this.#portals.get(cstring(body));
        const fault = this.#start(
          "execute",
          portal?.statement.sql ?? "",
          portal?.params,
        );
        const expected = this.#expected.at(-1);
        if (expected && portal) expected.statement = portal.statement;
        if (fault?.fail)
          step.raw = message("E", "queryfall injected fault", Buffer.alloc(4));
        step.delay = fault?.delay ?? 0;
        break;
      }
      case "C": {
        const name = cstring(body.subarray(1));
        if (body[0] === 0x53) this.#statements.delete(name);
        else this.#portals.delete(name);
        this.#expect("close");
        break;
      }
      case "S":
        this.#expect("sync");
        break;
      case "F":
        this.#expect("query");
        break;
    }
    return step;
  }

  /** Returns the bytes to pass to the client. */
  fromServer(frame: Frame): Buffer {
    const { type, body, raw } = frame;
    const current = this.#expected[0];
    switch (type) {
      case "1":
        this.#pop("parse");
        break;
      case "2":
        this.#pop("bind");
        break;
      case "3":
        this.#pop("close");
        break;
      case "t":
        // The statement's real parameter types, needed to read binary values.
        if (current?.statement)
          current.statement.types = parseParameterTypes(body);
        break;
      case "T":
      case "n":
        this.#pop("describe");
        break;
      case "D":
        if (current) {
          current.rows++;
          current.bytes += raw.length;
        }
        break;
      case "C":
        if (current)
          current.rows = Math.max(current.rows, rowsOf(cstring(body)) ?? 0);
        if (current?.kind === "execute") this.#finish(current);
        break;
      case "I":
      case "s":
        if (current?.kind === "execute") this.#finish(current);
        break;
      case "G":
        this.#copyingIn = true;
        // Sync messages that were already on their way are ignored by the server.
        if (current?.kind === "execute") this.#expected.length = 1;
        break;
      case "E":
        return this.#error(body, raw);
      case "Z":
        this.#becomeReady(body);
        break;
    }
    return raw;
  }

  /** The connection is gone; nothing that was running will finish. */
  close(reason = "connection closed"): void {
    for (const expected of this.#expected.splice(0))
      this.#end(expected, reason);
  }

  #expect(kind: Expected["kind"]): Expected {
    const start = this.#options.recorder.now();
    const expected: Expected = { kind, start, rows: 0, bytes: 0 };
    this.#expected.push(expected);
    return expected;
  }

  #start(
    kind: "query" | "execute",
    sql: string,
    params?: string[],
  ): Fault | null {
    const expected = this.#expect(kind);
    if (sql.trim() === "") return null;
    const fault = this.#options.faults.check(sql);
    expected.event = this.#record(sql, params, fault?.label, expected.start);
    expected.injected = fault?.fail ?? false;
    return fault;
  }

  #record(
    sql: string,
    params: string[] | undefined,
    fault: string | undefined,
    start: number,
  ): CaptureEvent {
    const { recorder, keepValues } = this.#options;
    const { shape, comments } = scanSql(sql);
    const event = recorder.beginEvent({
      source: "postgres",
      text: keepValues ? sql.trim() : shape,
      shape,
      hints: comments,
      start,
      transactionOwner: this.#inTransaction ? this.#owner : null,
      ...(keepValues && params?.length ? { params } : {}),
      ...(fault ? { fault } : {}),
    });
    this.#owner = event.requestId;
    return event;
  }

  #pop(kind: Expected["kind"]): void {
    if (this.#expected[0]?.kind === kind) this.#expected.shift();
  }

  #finish(expected: Expected): void {
    this.#expected.shift();
    this.#end(expected);
  }

  #end({ event, rows, bytes }: Expected, error?: string): void {
    if (!event) return;
    this.#options.recorder.endEvent(event, {
      rows,
      bytes,
      ...(error ? { error } : {}),
    });
  }

  #error(body: Buffer, raw: Buffer): Buffer {
    const current = this.#expected[0];
    if (!current) return raw;
    const { code, message: text } = parseError(body);
    const error = current.injected ? INJECTED_MESSAGE : `${code} ${text}`;
    this.#end(current, error);
    if (current.kind !== "query") {
      const sync = this.#expected.findIndex(
        (expected) => expected.kind === "sync",
      );
      const abandoned = this.#expected.splice(
        0,
        sync < 0 ? this.#expected.length : sync,
      );
      if (!current.event && current.statement?.sql) {
        // Parse, Bind or Describe failed. The error belongs to the Execute that was to follow.
        const execute = abandoned.find(
          ({ event, statement }) => event && statement === current.statement,
        );
        const event =
          execute?.event ??
          this.#record(
            current.statement.sql,
            undefined,
            undefined,
            current.start,
          );
        this.#end({ ...current, event }, error);
      }
      for (const expected of abandoned)
        this.#end(expected, "not run: an earlier step failed");
      this.#skipping = sync < 0;
    }
    return current.injected
      ? errorResponse(INJECTED_CODE, INJECTED_MESSAGE)
      : raw;
  }

  #becomeReady(body: Buffer): void {
    this.#inTransaction = body[0] !== 0x49;
    this.#copyingIn = false;
    if (!this.#ready) {
      this.#ready = true;
      return;
    }
    const end = this.#expected.findIndex(
      ({ kind }) => kind === "sync" || kind === "query",
    );
    for (const expected of this.#expected.splice(0, end + 1))
      this.#end(expected);
  }
}
