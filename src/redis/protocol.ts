export class RespError extends Error {}

const MAX_LINE = 1 << 20;

/** Reads commands from a Redis client: RESP arrays, or inline commands separated by spaces. */
export class CommandParser {
  #chunks: Buffer[] = [];
  #size = 0;
  /** Do not look again before this many bytes have arrived. */
  #needed = 1;

  *push(chunk: Buffer): Generator<{ args: Buffer[]; raw: Buffer }> {
    this.#hold(chunk);
    while (this.#size > 0 && this.#size >= this.#needed) {
      const data = this.remainder();
      this.#hold(data);
      const parsed = parseCommand(data);
      if (typeof parsed === "number") {
        this.#needed = parsed;
        return;
      }
      this.remainder();
      this.#hold(data.subarray(parsed.length));
      this.#needed = 1;
      yield { args: parsed.args, raw: data.subarray(0, parsed.length) };
    }
  }

  /** Bytes received but not yet returned as part of a command. */
  remainder(): Buffer {
    const all =
      this.#chunks.length === 1
        ? (this.#chunks[0] as Buffer)
        : Buffer.concat(this.#chunks);
    this.#chunks = [];
    this.#size = 0;
    return all;
  }

  #hold(data: Buffer): void {
    if (data.length === 0) return;
    this.#chunks.push(data);
    this.#size += data.length;
  }
}

/** Returns the command, or the number of bytes needed before it is worth trying again. */
function parseCommand(
  data: Buffer,
): { args: Buffer[]; length: number } | number {
  const line = (from: number): { text: string; next: number } | null => {
    const end = data.indexOf(10, from);
    if (end < 0) {
      if (data.length - from > MAX_LINE) throw new RespError("line too long");
      return null;
    }
    return {
      text: data.toString("latin1", from, end).replace(/\r$/, ""),
      next: end + 1,
    };
  };
  const head = line(0);
  if (!head) return data.length + 1;
  if (data[0] !== 0x2a) {
    const args = head.text.split(/\s+/).filter(Boolean);
    return {
      args: args.map((arg) => Buffer.from(arg, "latin1")),
      length: head.next,
    };
  }
  const count = lengthOf(head.text);
  const args: Buffer[] = [];
  let at = head.next;
  for (let i = 0; i < count; i++) {
    const header = line(at);
    if (!header) return data.length + 1;
    if (header.text[0] !== "$") throw new RespError("expected a bulk string");
    const size = lengthOf(header.text);
    const end = header.next + size + 2;
    if (data.length < end) return end;
    args.push(data.subarray(header.next, header.next + size));
    at = end;
  }
  return { args, length: at };
}

function lengthOf(line: string): number {
  const value = /^.(-?\d+)$/.exec(line)?.[1];
  if (value === undefined)
    throw new RespError(`bad length in "${line.slice(0, 20)}"`);
  return Math.max(0, Number(value));
}

interface ReplyHead {
  /** First character of the reply. */
  type: string;
  /** First line without the type, for errors and simple values. */
  line: string;
  nil: boolean;
}

export interface Reply extends ReplyHead {
  /** Offset in the chunk just after the reply. */
  end: number;
  bytes: number;
}

/** Finds where each reply ends without keeping the replies in memory. RESP2 and RESP3. */
export class ReplyParser {
  #line: Buffer[] = [];
  #lineSize = 0;
  #skip = 0;
  /** Values still expected in each open aggregate, outermost first. */
  #open: { left: number; attribute: boolean }[] = [];
  #top: ReplyHead | null = null;
  #bytes = 0;

  push(chunk: Buffer): Reply[] {
    const replies: Reply[] = [];
    let at = 0;
    while (at < chunk.length) {
      const from = at;
      let finished = false;
      if (this.#skip > 0) {
        const count = Math.min(this.#skip, chunk.length - at);
        this.#skip -= count;
        at += count;
        finished = this.#skip === 0;
      } else {
        const newline = chunk.indexOf(10, at);
        at = newline < 0 ? chunk.length : newline + 1;
        this.#line.push(chunk.subarray(from, at));
        this.#lineSize += at - from;
        if (this.#lineSize > MAX_LINE) throw new RespError("line too long");
        if (newline >= 0) {
          const line = Buffer.concat(this.#line)
            .toString("utf8")
            .replace(/\r?\n$/, "");
          this.#line = [];
          this.#lineSize = 0;
          finished = this.#header(line);
        }
      }
      this.#bytes += at - from;
      if (finished && this.#valueDone()) {
        const top = this.#top as ReplyHead;
        replies.push({ ...top, end: at, bytes: this.#bytes });
        this.#top = null;
        this.#bytes = 0;
      }
    }
    return replies;
  }

  /** Returns true when the line is a complete value on its own. */
  #header(line: string): boolean {
    const type = line[0] ?? "";
    const nil =
      type === "_" || ((type === "$" || type === "*") && line[1] === "-");
    if (this.#open.length === 0) this.#top = { type, line: line.slice(1), nil };
    switch (type) {
      case "+":
      case "-":
      case ":":
      case "_":
      case ",":
      case "#":
      case "(":
        return true;
      case "$":
      case "=":
      case "!":
        if (nil) return true;
        this.#skip = lengthOf(line) + 2;
        return false;
      case "*":
      case "~":
      case ">":
      case "%":
      case "|": {
        const count = lengthOf(line) * (type === "%" || type === "|" ? 2 : 1);
        if (count === 0) return type !== "|";
        this.#open.push({ left: count, attribute: type === "|" });
        return false;
      }
      default:
        throw new RespError(`unknown reply type "${line.slice(0, 20)}"`);
    }
  }

  /** Counts a finished value; returns true when it completes the whole reply. */
  #valueDone(): boolean {
    for (;;) {
      const parent = this.#open.at(-1);
      if (!parent) return true;
      parent.left--;
      if (parent.left > 0) return false;
      this.#open.pop();
      // An attribute only decorates the value that follows it.
      if (parent.attribute) return false;
    }
  }
}

export function encodeCommand(...args: string[]): Buffer {
  const parts = args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`);
  return Buffer.from(`*${args.length}\r\n${parts.join("")}`);
}
