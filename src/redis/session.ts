import type { FaultRules } from "../faults.ts";
import type { Recorder } from "../recorder.ts";
import { redisShape } from "../shape.ts";
import type { CaptureEvent } from "../types.ts";
import { encodeCommand, type ReplyParser } from "./protocol.ts";

export const INJECTED_REPLY = "ERR failed on purpose by a queryfall fault rule";
const MAX_ARG = 200;
const MAX_ARGS = 20;

/** After these the server sends messages on its own, so replies no longer pair up with commands. */
const STREAMING = new Set([
  "SUBSCRIBE",
  "PSUBSCRIBE",
  "SSUBSCRIBE",
  "MONITOR",
  "SYNC",
  "PSYNC",
]);

interface Expected {
  event: CaptureEvent;
  injected: boolean;
  streaming: boolean;
}

export interface RedisSessionOptions {
  recorder: Recorder;
  faults: FaultRules;
  keepValues: boolean;
}

function readable(arg: Buffer): string {
  const text = arg.subarray(0, MAX_ARG).toString("utf8");
  return arg.length > MAX_ARG ? `${text}...` : text;
}

/** Command as text, never including a password. */
export function describeCommand(args: Buffer[], keepValues: boolean): string {
  const words = args.slice(0, MAX_ARGS).map(readable);
  const name = (words[0] ?? "").toUpperCase();
  if (name === "AUTH") return "AUTH ***";
  const auth =
    name === "HELLO"
      ? words.findIndex((word) => word.toUpperCase() === "AUTH")
      : -1;
  if (auth > 0)
    return `${["HELLO", ...words.slice(1, auth)].join(" ")} AUTH ***`;
  if (name === "CONFIG" && words[1]?.toUpperCase() === "SET")
    return "CONFIG SET ***";
  if (name === "ACL" || name === "MIGRATE") return `${name} ***`;
  if (!keepValues) return redisShape(words);
  const quoted = words
    .slice(1)
    .map((word) => (/^[^\s"]+$/.test(word) ? word : JSON.stringify(word)));
  if (args.length > MAX_ARGS) quoted.push(`... ${args.length - MAX_ARGS} more`);
  return [name, ...quoted].join(" ");
}

/** Follows one Redis connection and pairs replies with commands. */
export class RedisSession {
  readonly #options: RedisSessionOptions;
  readonly #replies: ReplyParser;
  #expected: Expected[] = [];
  /** Part of the reply to a failed command, kept back until its end is known. */
  #held: Buffer[] = [];
  #streamAnnounced = false;
  recording = true;

  constructor(options: RedisSessionOptions, replies: ReplyParser) {
    this.#options = options;
    this.#replies = replies;
  }

  command(args: Buffer[], raw: Buffer): { raw: Buffer; delay: number } {
    if (args.length === 0 || this.#streamAnnounced || !this.recording)
      return { raw, delay: 0 };
    const { recorder, faults, keepValues } = this.#options;
    const name = (args[0] as Buffer).toString("latin1").toUpperCase();
    const fault = faults.check(describeCommand(args, true));
    const text = describeCommand(args, keepValues);
    const event = recorder.beginEvent({
      source: "redis",
      text,
      shape: text.endsWith("***")
        ? text
        : redisShape(args.slice(0, 3).map(readable)),
      ...(fault ? { fault: fault.label } : {}),
    });
    const injected = fault?.fail ?? false;
    const streaming = STREAMING.has(name) && !injected;
    if (streaming) this.#streamAnnounced = true;
    this.#expected.push({ event, injected, streaming });
    // An unknown command fails on the real server too, so MULTI is aborted as it would be.
    return {
      raw: injected ? encodeCommand("QUERYFALL.INJECTED.FAULT") : raw,
      delay: fault?.delay ?? 0,
    };
  }

  /** Returns the bytes to pass to the client. */
  replies(chunk: Buffer): Buffer {
    if (!this.recording) return chunk;
    const out: Buffer[] = [];
    let from = 0;
    for (const reply of this.#replies.push(chunk)) {
      const piece = chunk.subarray(from, reply.end);
      from = reply.end;
      const current = this.#expected[0];
      if (reply.type === ">" && !current?.streaming) {
        out.push(...this.#held.splice(0), piece);
        continue;
      }
      if (current?.injected) {
        this.#held = [];
        out.push(Buffer.from(`-${INJECTED_REPLY}\r\n`));
      } else {
        out.push(piece);
      }
      this.#expected.shift();
      if (current) {
        const error =
          reply.type === "-" || reply.type === "!" ? reply.line : undefined;
        this.#options.recorder.endEvent(current.event, {
          bytes: reply.bytes,
          ...(reply.nil ? { result: "nil" } : {}),
          ...(current.injected
            ? { error: INJECTED_REPLY }
            : error !== undefined
              ? { error }
              : {}),
        });
      }
      if (current?.streaming) {
        this.recording = false;
        break;
      }
    }
    const rest = chunk.subarray(from);
    if (this.recording && this.#expected[0]?.injected) this.#held.push(rest);
    else out.push(rest);
    return Buffer.concat(out);
  }

  close(reason = "connection closed"): void {
    for (const { event } of this.#expected.splice(0)) {
      this.#options.recorder.endEvent(event, { error: reason });
    }
  }

  /** Stops recording and returns any bytes that were kept back. */
  giveUp(): Buffer {
    this.recording = false;
    this.close("not recorded any further");
    return Buffer.concat(this.#held.splice(0));
  }
}
