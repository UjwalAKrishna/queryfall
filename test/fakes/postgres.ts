import { createServer, type Server, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CANCEL_REQUEST,
  cstring,
  Framer,
  message,
  parseBind,
  parseParse,
  SSL_REQUEST,
} from "../../src/pg/protocol.ts";

export interface FakeResult {
  fields?: string[];
  rows?: (string | null)[][];
  tag?: string;
  /** Milliseconds before the answer is sent. */
  delay?: number;
}

export type FakeHandler = (
  sql: string,
  params: (string | null)[],
) => FakeResult;

export interface FakePostgresOptions {
  handler: FakeHandler;
  /** Ask for this password in clear text. */
  password?: string;
  /** Statements in the order the server ran them. */
  log?: string[];
}

class SqlError extends Error {
  readonly code: string;

  constructor(code: string, text: string) {
    super(text);
    this.code = code;
  }
}

/** Throws the error a real server would report for this code. */
export function fail(code: string, text: string): never {
  throw new SqlError(code, text);
}

const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
/** int2, int4 and int8, which clients may send in binary. */
const INTEGER_TYPES = new Set([21, 23, 20]);
const readInteger = (value: Buffer): bigint =>
  value.length === 8
    ? value.readBigInt64BE()
    : BigInt(value.readIntBE(0, value.length));
const byte = (value: string) => Buffer.from(value, "latin1");

function rowDescription(fields: string[]): Buffer {
  const columns = fields.map((name) =>
    Buffer.concat([
      byte(`${name}\0`),
      int32(0),
      int16(0),
      int32(25),
      int16(-1),
      int32(-1),
      int16(0),
    ]),
  );
  return message("T", int16(fields.length), ...columns);
}

function dataRow(row: (string | null)[]): Buffer {
  const cells = row.map((cell) =>
    cell === null
      ? int32(-1)
      : Buffer.concat([int32(Buffer.byteLength(cell)), Buffer.from(cell)]),
  );
  return message("D", int16(row.length), ...cells);
}

function sqlError(error: unknown): Buffer {
  const { code, message: text } = error as SqlError;
  return message(
    "E",
    "SERROR",
    "VERROR",
    `C${code ?? "XX000"}`,
    `M${text}`,
    byte("\0"),
  );
}

/**
 * Speaks the Postgres 3.0 protocol well enough for real client libraries: simple and extended
 * queries, transaction status, errors that skip to the next Sync, and COPY FROM STDIN.
 */
export function createFakePostgres(options: FakePostgresOptions): Server {
  return createServer((socket) => {
    socket.setNoDelay(true);
    socket.on("error", () => socket.destroy());
    void serve(socket, options).catch(() => socket.destroy());
  });
}

async function serve(
  socket: Socket,
  options: FakePostgresOptions,
): Promise<void> {
  const framer = new Framer();
  const statements = new Map<string, { sql: string; types: number[] }>();
  const portals = new Map<string, { sql: string; params: (string | null)[] }>();
  let startup: Buffer | null = Buffer.alloc(0);
  let status: "I" | "T" | "E" = "I";
  let skipping = false;
  let copying: "simple" | "extended" | null = null;
  let copied = 0;

  const ready = () => socket.write(message("Z", byte(status)));

  const execute = async (
    sql: string,
    params: (string | null)[],
    describe: boolean,
  ) => {
    options.log?.push(sql);
    const word =
      /^\s*(?:\/\*.*?\*\/\s*)*(\w*)/s.exec(sql)?.[1]?.toUpperCase() ?? "";
    if (status === "E" && word !== "ROLLBACK" && word !== "COMMIT") {
      fail(
        "25P02",
        "current transaction is aborted, commands ignored until end of transaction block",
      );
    }
    if (word === "BEGIN" || word === "COMMIT" || word === "ROLLBACK") {
      const tag = status === "E" ? "ROLLBACK" : word;
      status = word === "BEGIN" ? "T" : "I";
      socket.write(message("C", tag));
      return;
    }
    if (/^(?:SET|RESET|DEALLOCATE|CLOSE|UNLISTEN)$/.test(word)) {
      socket.write(message("C", word));
      return;
    }
    if (
      !/^(?:SELECT|INSERT|UPDATE|DELETE|CREATE|WITH|TRUNCATE|COPY)$/.test(word)
    ) {
      fail("42601", `syntax error at or near "${sql.trim().split(/\s/)[0]}"`);
    }
    if (word === "COPY") {
      socket.write(message("G", Buffer.from([0]), int16(1), int16(0)));
      copied = 0;
      copying = describe ? "simple" : "extended";
      return;
    }
    const result = options.handler(sql, params);
    if (result.delay) await sleep(result.delay);
    if (describe && result.fields) socket.write(rowDescription(result.fields));
    for (const row of result.rows ?? []) socket.write(dataRow(row));
    socket.write(
      message("C", result.tag ?? `${word} ${result.rows?.length ?? 0}`),
    );
  };

  const failed = (error: unknown) => {
    if (status === "T") status = "E";
    socket.write(sqlError(error));
  };

  const start = () => {
    socket.write(message("R", int32(0)));
    socket.write(message("S", "server_version", "17.0"));
    socket.write(message("S", "client_encoding", "UTF8"));
    socket.write(message("K", int32(4321), int32(8765)));
    ready();
  };

  const handle = async (type: string, body: Buffer) => {
    if (copying && (type === "d" || type === "S" || type === "H")) {
      if (type === "d")
        copied += body.toString("utf8").split("\n").filter(Boolean).length;
      return;
    }
    if (skipping && type !== "S") return;
    switch (type) {
      case "p":
        if (cstring(body) === options.password) start();
        else {
          socket.end(
            sqlError(new SqlError("28P01", "password authentication failed")),
          );
        }
        break;
      case "Q":
        try {
          for (const sql of cstring(body)
            .split(";")
            .filter((part) => part.trim())) {
            await execute(sql, [], true);
          }
        } catch (error) {
          failed(error);
        }
        if (!copying) ready();
        break;
      case "P": {
        const { name, sql, types } = parseParse(body);
        if (/\bsyntax_error\b/.test(sql))
          fail("42601", 'syntax error at or near "syntax_error"');
        statements.set(name, { sql, types });
        socket.write(message("1"));
        break;
      }
      case "B": {
        const bind = parseBind(body);
        const statement = statements.get(bind.statement);
        if (!statement)
          fail(
            "26000",
            `prepared statement "${bind.statement}" does not exist`,
          );
        const params = bind.values.map((value, index) => {
          const format =
            bind.formats.length === 1 ? bind.formats[0] : bind.formats[index];
          // Clients that leave the type to the server get int4 from Describe.
          const type = statement.types[index] || 23;
          if (value && format === 1 && INTEGER_TYPES.has(type)) {
            return String(readInteger(value));
          }
          return value?.toString("utf8") ?? null;
        });
        portals.set(bind.portal, { sql: statement.sql, params });
        socket.write(message("2"));
        break;
      }
      case "D": {
        const name = cstring(body.subarray(1));
        const target =
          body[0] === 0x53 ? statements.get(name) : portals.get(name);
        if (!target) fail("26000", "nothing to describe");
        if (body[0] === 0x53) {
          const count = new Set(target.sql.match(/\$\d+/g)).size;
          socket.write(
            message(
              "t",
              int16(count),
              ...Array.from({ length: count }, () => int32(23)),
            ),
          );
        }
        const reads = /^\s*(?:\/\*.*?\*\/\s*)*(?:SELECT|WITH)/is.test(
          target.sql,
        );
        const fields = reads
          ? options.handler(target.sql, []).fields
          : undefined;
        socket.write(fields ? rowDescription(fields) : message("n"));
        break;
      }
      case "E": {
        const portal = portals.get(cstring(body));
        if (!portal) fail("34000", `portal "${cstring(body)}" does not exist`);
        await execute(portal.sql, portal.params, false);
        break;
      }
      case "C":
        socket.write(message("3"));
        break;
      case "S":
        skipping = false;
        ready();
        break;
      case "c":
      case "f": {
        const simple = copying === "simple";
        copying = null;
        socket.write(message("C", `COPY ${copied}`));
        if (simple) ready();
        break;
      }
      case "X":
        socket.end();
        break;
    }
  };

  for await (const received of socket) {
    let chunk = received as Buffer;
    if (startup) {
      startup = Buffer.concat([startup, chunk]);
      while (
        startup &&
        startup.length >= 8 &&
        startup.length >= startup.readUInt32BE(0)
      ) {
        const length: number = startup.readUInt32BE(0);
        const code: number = startup.readUInt32BE(4);
        const rest: Buffer = startup.subarray(length);
        if (code === SSL_REQUEST) {
          socket.write("N");
          startup = rest;
        } else if (code === CANCEL_REQUEST) {
          options.log?.push("CANCEL");
          socket.end();
          return;
        } else {
          startup = null;
          chunk = rest;
          if (options.password === undefined) start();
          else socket.write(message("R", int32(3)));
        }
      }
      if (startup) continue;
    }
    for (const { type, body } of framer.push(chunk)) {
      if (type === null) continue;
      try {
        await handle(type, body);
      } catch (error) {
        failed(error);
        skipping = true;
      }
    }
  }
}
