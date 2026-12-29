/** Messages longer than this are not held in memory; only their beginning is looked at. */
const MAX_WHOLE = 1 << 20;
const MAX_VALUE = 200;
const MAX_PARAMS = 100;

export const SSL_REQUEST = 80877103;
export const GSS_REQUEST = 80877104;
export const CANCEL_REQUEST = 80877102;

export interface Frame {
  /** Message type as a character, or null for the rest of a message that was too long to hold. */
  type: string | null;
  /** Payload without type and length; cut short for a very long message. */
  body: Buffer;
  /** Exactly the bytes that were received. */
  raw: Buffer;
}

export class ProtocolError extends Error {}

/** Cuts a stream of typed Postgres messages into frames. Every input byte appears in one `raw`. */
export class Framer {
  #rest: Buffer = Buffer.alloc(0);
  #skip = 0;

  *push(chunk: Buffer): Generator<Frame> {
    this.#rest =
      this.#rest.length === 0 ? chunk : Buffer.concat([this.#rest, chunk]);
    while (this.#rest.length > 0) {
      if (this.#skip > 0) {
        const raw = this.#take(Math.min(this.#skip, this.#rest.length));
        this.#skip -= raw.length;
        yield { type: null, body: raw.subarray(raw.length), raw };
        continue;
      }
      if (this.#rest.length < 5) return;
      const length = this.#rest.readUInt32BE(1);
      if (length < 4)
        throw new ProtocolError(`impossible message length ${length}`);
      const total = length + 1;
      if (this.#rest.length < total && total <= MAX_WHOLE) return;
      if (this.#rest.length < total && this.#rest.length < MAX_WHOLE / 4)
        return;
      const raw = this.#take(Math.min(total, this.#rest.length));
      this.#skip = total - raw.length;
      yield {
        type: String.fromCharCode(raw[0] as number),
        body: raw.subarray(5),
        raw,
      };
    }
  }

  /** Bytes received but not yet returned as part of a frame. */
  remainder(): Buffer {
    return this.#take(this.#rest.length);
  }

  #take(count: number): Buffer {
    const taken = this.#rest.subarray(0, count);
    this.#rest = this.#rest.subarray(count);
    return taken;
  }
}

/** Reads fields from a message body. Reading past the end yields empty values, never an error. */
class Reader {
  #body: Buffer;
  #at = 0;

  constructor(body: Buffer) {
    this.#body = body;
  }

  text(): string {
    const zero = this.#body.indexOf(0, this.#at);
    const end = zero < 0 ? this.#body.length : zero;
    const value = this.#body.toString("utf8", this.#at, end);
    this.#at = end + 1;
    return value;
  }

  int16(): number {
    const value =
      this.#at + 2 <= this.#body.length ? this.#body.readUInt16BE(this.#at) : 0;
    this.#at += 2;
    return value;
  }

  int32(): number {
    const value =
      this.#at + 4 <= this.#body.length ? this.#body.readInt32BE(this.#at) : 0;
    this.#at += 4;
    return value;
  }

  bytes(length: number): Buffer {
    const value = this.#body.subarray(this.#at, this.#at + length);
    this.#at += length;
    return value;
  }
}

export function cstring(body: Buffer): string {
  return new Reader(body).text();
}

export function parseParse(body: Buffer): {
  name: string;
  sql: string;
  types: number[];
} {
  const reader = new Reader(body);
  const name = reader.text();
  const sql = reader.text();
  const types = Array.from({ length: reader.int16() }, () => reader.int32());
  return { name, sql, types };
}

export interface Bind {
  portal: string;
  statement: string;
  formats: number[];
  /** Null stands for SQL NULL. */
  values: (Buffer | null)[];
  total: number;
}

export function parseBind(body: Buffer): Bind {
  const reader = new Reader(body);
  const portal = reader.text();
  const statement = reader.text();
  const formats = Array.from({ length: reader.int16() }, () => reader.int16());
  const total = reader.int16();
  const values = Array.from({ length: Math.min(total, MAX_PARAMS) }, () => {
    const length = reader.int32();
    return length < 0 ? null : reader.bytes(length);
  });
  return { portal, statement, formats, values, total };
}

/** Types listed in a ParameterDescription message. */
export function parseParameterTypes(body: Buffer): number[] {
  const reader = new Reader(body);
  return Array.from({ length: reader.int16() }, () => reader.int32());
}

export function parseError(body: Buffer): { code: string; message: string } {
  const reader = new Reader(body);
  const fields = new Map<string, string>();
  for (let entry = reader.text(); entry !== ""; entry = reader.text()) {
    fields.set(entry[0] as string, entry.slice(1));
  }
  return {
    code: fields.get("C") ?? "",
    message: fields.get("M") ?? "unknown error",
  };
}

/** "INSERT 0 3" and "SELECT 3" both mean 3 rows. */
export function rowsOf(tag: string): number | undefined {
  const count = /\s(\d+)$/.exec(tag)?.[1];
  return count === undefined ? undefined : Number(count);
}

function shorten(text: string): string {
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}...` : text;
}

/** Text-like types: their binary form is the text itself. */
const TEXT_TYPES = new Set([18, 19, 25, 114, 705, 1042, 1043]);
/** Array types of the element types below. The element type is repeated inside the value. */
const ARRAY_TYPES = new Set([
  1000, 1005, 1007, 1009, 1014, 1015, 1016, 1021, 1022, 1028, 1115, 1182, 1183,
  1185, 1231, 2951, 3807, 199,
]);
const MAX_ELEMENTS = 20;
/** Postgres counts dates and times from 2000-01-01. */
const EPOCH_MS = Date.UTC(2000, 0, 1);

function decodeTimestamp(value: bigint): string | null {
  if (value === 0x7fffffffffffffffn) return "infinity";
  if (value === -0x8000000000000000n) return "-infinity";
  const micros = ((value % 1_000_000n) + 1_000_000n) % 1_000_000n;
  const date = new Date(Number((value - micros) / 1_000n) + EPOCH_MS);
  if (Number.isNaN(date.getTime())) return null;
  const fraction = micros === 0n ? "" : `.${String(micros).padStart(6, "0")}`;
  return date.toISOString().replace("T", " ").replace(".000Z", fraction);
}

function decodeDate(days: number): string | null {
  if (days === 0x7fffffff) return "infinity";
  if (days === -0x80000000) return "-infinity";
  const date = new Date(days * 86_400_000 + EPOCH_MS);
  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString().replace(/T.*/, "");
}

/** Digits in base 10000 with the position of the first one, a sign and the number of decimals. */
function decodeNumeric(value: Buffer): string | null {
  if (value.length < 8) return null;
  const count = value.readUInt16BE(0);
  const weight = value.readInt16BE(2);
  const sign = value.readUInt16BE(4);
  const decimals = value.readUInt16BE(6);
  if (sign === 0xc000) return "NaN";
  if (sign === 0xd000) return "Infinity";
  if (sign === 0xf000) return "-Infinity";
  // Extreme exponents would only produce a long run of zeros.
  if (value.length !== 8 + count * 2 || weight > 50 || decimals > MAX_VALUE)
    return null;
  const digit = (index: number) =>
    String(
      index >= 0 && index < count ? value.readUInt16BE(8 + index * 2) : 0,
    ).padStart(4, "0");
  let whole = "";
  for (let i = 0; i <= weight; i++) whole += digit(i);
  let fraction = "";
  for (let i = weight + 1; fraction.length < decimals; i++)
    fraction += digit(i);
  return `${sign === 0x4000 ? "-" : ""}${whole.replace(/^0+(?=\d)/, "") || "0"}${decimals > 0 ? `.${fraction.slice(0, decimals)}` : ""}`;
}

/** One-dimensional arrays, as in `id = ANY($1)`. */
function decodeArray(value: Buffer): string | null {
  const reader = new Reader(value);
  const dimensions = reader.int32();
  reader.int32();
  const type = reader.int32();
  if (dimensions === 0 && value.length === 12) return "{}";
  if (dimensions !== 1 || value.length < 20 || ARRAY_TYPES.has(type))
    return null;
  const count = reader.int32();
  reader.int32();
  const items = Array.from({ length: Math.min(count, MAX_ELEMENTS) }, () => {
    const length = reader.int32();
    if (length < 0) return "NULL";
    const item = decodeBinary(reader.bytes(length), type);
    return /^[^\s{},"\\]+$/.test(item) ? item : JSON.stringify(item);
  });
  if (count > items.length) items.push(`... ${count - items.length} more`);
  return `{${items.join(",")}}`;
}

/** Null when the bytes are not what the type should look like. */
function decodeTyped(value: Buffer, type: number): string | null {
  const size = value.length;
  if (type === 1082 && size === 4) return decodeDate(value.readInt32BE());
  if (type === 1114 && size === 8)
    return decodeTimestamp(value.readBigInt64BE());
  if (type === 1184 && size === 8) {
    const text = decodeTimestamp(value.readBigInt64BE());
    return text === null || text.endsWith("infinity") ? text : `${text}+00`;
  }
  if (type === 1083 && size === 8)
    return (
      decodeTimestamp(value.readBigInt64BE())?.replace(/^\S+ /, "") ?? null
    );
  if (type === 1700) return decodeNumeric(value);
  if (type === 3802 && value[0] === 1)
    return value.toString("utf8", 1, MAX_VALUE * 4);
  if (ARRAY_TYPES.has(type)) return decodeArray(value);
  return null;
}

function decodeBinary(value: Buffer, type: number | undefined): string {
  const size = value.length;
  if (type === 16 && size === 1) return value[0] === 0 ? "false" : "true";
  if (type === 21 && size === 2) return String(value.readInt16BE());
  if (type === 23 && size === 4) return String(value.readInt32BE());
  if (type === 20 && size === 8) return String(value.readBigInt64BE());
  if (type === 700 && size === 4) return String(value.readFloatBE());
  if (type === 701 && size === 8) return String(value.readDoubleBE());
  if (type === 2950 && size === 16) {
    return value
      .toString("hex")
      .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
  }
  if (type === 26 && size === 4) return String(value.readUInt32BE());
  if (type !== undefined) {
    if (TEXT_TYPES.has(type)) return shorten(value.toString("utf8"));
    const text = decodeTyped(value, type);
    if (text !== null) return shorten(text);
  }
  const hex = value.subarray(0, 16).toString("hex");
  return `0x${hex}${size > 16 ? `... (${size} bytes)` : ""}`;
}

/** Bind values as readable text. */
export function describeValues(bind: Bind, types: number[]): string[] {
  const values = bind.values.map((value, index) => {
    if (value === null) return "NULL";
    const format =
      bind.formats.length === 1 ? bind.formats[0] : bind.formats[index];
    if (format === 1) return decodeBinary(value, types[index]);
    return shorten(value.toString("utf8"));
  });
  if (bind.total > values.length)
    values.push(`... ${bind.total - values.length} more`);
  return values;
}

export function message(type: string, ...parts: (string | Buffer)[]): Buffer {
  const body = Buffer.concat(
    parts.map((part) =>
      typeof part === "string" ? Buffer.from(`${part}\0`) : part,
    ),
  );
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeUInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

export function errorResponse(code: string, text: string): Buffer {
  const fields = ["SERROR", "VERROR", `C${code}`, `M${text}`, ""];
  return message("E", ...fields);
}
