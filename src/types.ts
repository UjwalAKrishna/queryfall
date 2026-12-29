export type Source = "postgres" | "redis" | "http";
export type Confidence = "exact" | "probable";

/** How a call was matched to a request. "trace" and "serial" are exact, the rest are guesses. */
export type Via =
  "trace" | "serial" | "window" | "transaction" | "after-response";

export interface CaptureEvent {
  id: number;
  source: Source;
  /** SQL text, Redis command or "METHOD url". */
  text: string;
  /** The text with values removed; equal shapes are the same statement. */
  shape: string;
  params?: string[];
  /** Milliseconds since the session started. */
  start: number;
  /** Null while the call is still running. */
  duration: number | null;
  rows?: number;
  bytes?: number;
  /** Short result such as an HTTP status or "nil". */
  result?: string;
  error?: string;
  /** Set when a fault rule changed this call. */
  fault?: string;
  requestId: number | null;
  confidence: Confidence | null;
  via: Via | null;
  /** How many requests could have caused the call. */
  candidates: number;
}

export interface RequestRecord {
  id: number;
  method: string;
  url: string;
  traceId: string;
  /** Wall clock time in ISO 8601. */
  startedAt: string;
  /** Milliseconds since the session started. */
  start: number;
  /** Time spent waiting for other requests in serial mode. */
  queued: number;
  firstByte: number | null;
  duration: number | null;
  status: number | null;
  bytes: number;
  error?: string;
  /** Serial mode, and no other request overlapped with this one. */
  exclusive: boolean;
  events: CaptureEvent[];
  /** Calls not kept because the request made too many. */
  dropped: number;
}

export interface Group {
  source: Source;
  shape: string;
  count: number;
  /** Sum of the durations of the finished calls. */
  time: number;
  /** Number of different values the shape was called with. */
  distinct: number;
  /** True when the shape repeats often enough to look like an N+1. */
  repeated: boolean;
  eventIds: number[];
}

export interface RequestSummary {
  id: number;
  method: string;
  url: string;
  startedAt: string;
  status: number | null;
  duration: number | null;
  queued: number;
  error?: string;
  counts: Record<Source, number>;
  callTime: number;
  exact: number;
  probable: number;
  failed: number;
  repeated: number;
}

export interface RequestDetail extends RequestRecord {
  summary: RequestSummary;
  groups: Group[];
}

export interface DiffRow {
  source: Source;
  shape: string;
  status: "added" | "removed" | "changed" | "same";
  countA: number;
  countB: number;
  timeA: number;
  timeB: number;
}

export interface RequestDiff {
  a: RequestSummary;
  b: RequestSummary;
  /** Same method and path (the query string may differ). */
  sameRequest: boolean;
  /** Same shapes, called the same number of times. */
  sameCalls: boolean;
  rows: DiffRow[];
}

export interface FaultRule {
  id: number;
  action: "delay" | "fail";
  /** Milliseconds, for "delay". */
  ms: number;
  /** Plain text (any case) or /regular expression/flags. */
  match: string;
  hits: number;
}

export interface TargetInfo {
  name: string;
  /** What is captured, or why it is not. */
  detail: string;
  active: boolean;
}

export interface SessionState {
  version: string;
  serial: boolean;
  appUrl: string;
  targets: TargetInfo[];
  faults: FaultRule[];
  requests: RequestSummary[];
  unattributed: number;
}
