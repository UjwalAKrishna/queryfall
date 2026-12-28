import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { type TestContext, test } from "node:test";
import pg from "pg";
import { FaultRules } from "../src/faults.ts";
import {
  describeValues,
  Framer,
  message,
  ProtocolError,
  parseError,
  SSL_REQUEST,
} from "../src/pg/protocol.ts";
import { createPgProxy } from "../src/pg/proxy.ts";
import { INJECTED_MESSAGE } from "../src/pg/session.ts";
import { Recorder } from "../src/recorder.ts";
import {
  createFakePostgres,
  type FakeHandler,
  fail,
} from "./fakes/postgres.ts";
import { serve, until } from "./helpers/tools.ts";

const handler: FakeHandler = (sql, params) => {
  if (/boom/.test(sql)) fail("42P01", 'relation "boom" does not exist');
  const seconds = /pg_sleep\(([\d.]+)\)/.exec(sql)?.[1];
  if (seconds)
    return { fields: ["ok"], rows: [["1"]], delay: Number(seconds) * 1000 };
  if (/generate/.test(sql)) {
    return {
      fields: ["n"],
      rows: Array.from({ length: 5000 }, (_, n) => [String(n)]),
    };
  }
  if (/^\s*UPDATE/.test(sql)) return { tag: "UPDATE 3" };
  return { fields: ["value"], rows: [[params[0] ?? "x"]] };
};

async function setUp(
  t: TestContext,
  options: { keepValues?: boolean; password?: string } = {},
) {
  const log: string[] = [];
  const recorder = new Recorder();
  const faults = new FaultRules();
  const warnings: string[] = [];
  const fake = createFakePostgres({
    handler,
    log,
    ...(options.password ? { password: options.password } : {}),
  });
  const target = { host: "127.0.0.1", port: await serve(t, fake) };
  const port = await serve(
    t,
    createPgProxy({
      recorder,
      faults,
      target,
      keepValues: options.keepValues ?? true,
      warn: (text) => warnings.push(text),
    }),
  );
  const client = async (more: pg.ClientConfig = {}) => {
    const db = new pg.Client({
      host: "127.0.0.1",
      port,
      user: "me",
      database: "shop",
      ...more,
    });
    db.on("error", () => {});
    await db.connect();
    t.after(() => db.end().catch(() => {}));
    return db;
  };
  return {
    recorder,
    faults,
    log,
    warnings,
    port,
    client,
    events: () => recorder.unattributed(),
  };
}

test("framing survives any split of the stream", () => {
  const stream = Buffer.concat([
    message("Q", "SELECT 1"),
    message("Z", Buffer.from("I")),
    message("H"),
    message("D", Buffer.alloc(300, 7)),
  ]);
  for (let size = 1; size <= stream.length; size++) {
    const framer = new Framer();
    const raw: Buffer[] = [];
    const types: (string | null)[] = [];
    for (let at = 0; at < stream.length; at += size) {
      for (const frame of framer.push(stream.subarray(at, at + size))) {
        types.push(frame.type);
        raw.push(frame.raw);
      }
    }
    assert.deepEqual(types, ["Q", "Z", "H", "D"]);
    assert.deepEqual(Buffer.concat(raw), stream);
  }
});

test("very long messages pass through in pieces", () => {
  const stream = Buffer.concat([
    message("d", Buffer.alloc(3 << 20, 1)),
    message("S"),
  ]);
  const framer = new Framer();
  const raw: Buffer[] = [];
  const types: string[] = [];
  for (let at = 0; at < stream.length; at += 65536) {
    for (const frame of framer.push(stream.subarray(at, at + 65536))) {
      raw.push(frame.raw);
      if (frame.type) types.push(frame.type);
    }
  }
  assert.deepEqual(types, ["d", "S"]);
  assert.ok(Buffer.concat(raw).equals(stream));
  assert.throws(
    () => [...framer.push(Buffer.from([65, 0, 0, 0, 1]))],
    ProtocolError,
  );
});

test("simple and extended queries are recorded with rows, values and time", async (t) => {
  const { client, events } = await setUp(t);
  const db = await client();
  assert.equal((await db.query("SELECT 'a' AS value")).rows[0].value, "x");
  assert.equal(
    (await db.query("SELECT $1 AS value", ["hello"])).rows[0].value,
    "hello",
  );
  await db.query("UPDATE t SET a = $1", [null]);
  await db.query("SELECT pg_sleep(0.06)");
  assert.equal((await db.query("SELECT generate")).rows.length, 5000);

  const seen = events();
  assert.deepEqual(
    seen.map(({ text, params, rows, error }) => [text, params, rows, error]),
    [
      ["SELECT 'a' AS value", undefined, 1, undefined],
      ["SELECT $1 AS value", ["hello"], 1, undefined],
      ["UPDATE t SET a = $1", ["NULL"], 3, undefined],
      ["SELECT pg_sleep(0.06)", undefined, 1, undefined],
      ["SELECT generate", undefined, 5000, undefined],
    ],
  );
  assert.ok((seen[3]?.duration ?? 0) >= 50, `slept ${seen[3]?.duration} ms`);
});

test("binary values are readable", () => {
  // The bytes the send functions of Postgres produce for these values.
  const cases: [number, string, string][] = [
    [16, "01", "true"],
    [21, "fffe", "-2"],
    [23, "0000002a", "42"],
    [20, "7fffffffffffffff", "9223372036854775807"],
    [26, "ffffffff", "4294967295"],
    [25, "68c3a9", "h\u00e9"],
    [1082, "0000251a", "2026-01-02"],
    [1082, "ffffffff", "1999-12-31"],
    [1082, "7fffffff", "infinity"],
    [1114, "0002ea5dbb151340", "2026-01-02 03:04:05"],
    [1114, "0002ea5dbb15137c", "2026-01-02 03:04:05.000060"],
    [1114, "ffffffffffffffff", "1999-12-31 23:59:59.999999"],
    [1184, "0002ea5dbb151340", "2026-01-02 03:04:05+00"],
    [1184, "8000000000000000", "-infinity"],
    [1083, "0000000292555340", "03:04:05"],
    [1700, "000300014000000400010929029e", "-12345.0670"],
    [1700, "0001ffff00000003000a", "0.001"],
    [1700, "0001000100000000000c", "120000"],
    [1700, "0000000000000002", "0.00"],
    [1700, "00000000c0000000", "NaN"],
    [3802, `01${Buffer.from('{"a": 1}').toString("hex")}`, '{"a": 1}'],
    [
      1007,
      "00000001000000000000001700000002000000010000000400000007000000040000002a",
      "{7,42}",
    ],
    [
      1009,
      "000000010000000100000019000000020000000100000003612062ffffffff",
      '{"a b",NULL}',
    ],
    [1007, "000000000000000000000017", "{}"],
    [17, "00ff", "0x00ff"],
    // Not what the type should look like: shown as bytes, never an error.
    [1082, "00", "0x00"],
    [1114, "7ffffffffffffffe", "0x7ffffffffffffffe"],
    [1700, "0005000000000000", "0x0005000000000000"],
    [1007, "00000001", "0x00000001"],
  ];
  for (const [type, hex, text] of cases) {
    const value = Buffer.from(hex, "hex");
    const bind = {
      portal: "",
      statement: "",
      formats: [1],
      values: [value],
      total: 1,
    };
    assert.deepEqual(describeValues(bind, [type]), [text], `${type} ${hex}`);
  }
});

test("a failed parse takes the time the server needed for it", async (t) => {
  const slow = createServer((socket) => {
    let started = false;
    socket.on("error", () => {});
    socket.on("data", () => {
      if (started) {
        setTimeout(() => {
          socket.write(message("E", "SERROR", "C42601", "Mbad", ""));
          socket.write(message("Z", Buffer.from("I")));
        }, 60);
        return;
      }
      started = true;
      socket.write(message("R", Buffer.alloc(4)));
      socket.write(message("Z", Buffer.from("I")));
    });
  });
  const recorder = new Recorder();
  const proxy = createPgProxy({
    recorder,
    faults: new FaultRules(),
    target: { host: "127.0.0.1", port: await serve(t, slow) },
    keepValues: true,
    warn: (text) => assert.fail(text),
  });
  const app = connect(await serve(t, proxy), "127.0.0.1");
  t.after(() => app.destroy());
  // Version 3.0 and no parameters.
  app.write(Buffer.from("000000090003000000", "hex"));
  await once(app, "data");
  // Parse and Sync without the Execute, as pg8000 and asyncpg send them.
  app.write(
    Buffer.concat([message("P", "", "SELEC 1", Buffer.alloc(2)), message("S")]),
  );
  await until(() => recorder.unattributed()[0]?.duration != null, "the error");
  const [event] = recorder.unattributed();
  assert.equal(event?.error, "42601 bad");
  assert.ok((event?.duration ?? 0) >= 50, `${event?.duration} ms`);
});

test("a prepared statement that is reused keeps its text", async (t) => {
  const { client, events } = await setUp(t);
  const db = await client();
  for (const id of ["1", "2", "3"]) {
    await db.query({ name: "by-id", text: "SELECT $1 AS value", values: [id] });
  }
  assert.deepEqual(
    events().map((event) => [event.text, event.params?.[0]]),
    [
      ["SELECT $1 AS value", "1"],
      ["SELECT $1 AS value", "2"],
      ["SELECT $1 AS value", "3"],
    ],
  );
});

test("server errors reach the client and the record, and the connection stays usable", async (t) => {
  const { client, events } = await setUp(t);
  const db = await client();
  await assert.rejects(db.query("SELECT * FROM boom"), /does not exist/);
  await assert.rejects(
    db.query("SELECT * FROM boom WHERE id = $1", [1]),
    /does not exist/,
  );
  await assert.rejects(
    db.query("SELECT syntax_error WHERE id = $1", [1]),
    /syntax error/,
  );
  assert.equal(
    (await db.query("SELECT $1 AS value", ["still here"])).rows[0].value,
    "still here",
  );
  assert.deepEqual(
    events().map((event) => event.error),
    [
      '42P01 relation "boom" does not exist',
      '42P01 relation "boom" does not exist',
      '42601 syntax error at or near "syntax_error"',
      undefined,
    ],
  );
});

test("a delay rule slows down only what it matches", async (t) => {
  const { client, faults, events } = await setUp(t);
  const db = await client();
  faults.add({ action: "delay", ms: 120, match: "slow_table" });
  await db.query("SELECT 1 AS fast");
  const started = performance.now();
  await db.query("SELECT $1 AS slow_table", [1]);
  const slow = performance.now() - started;
  assert.ok(slow >= 110, `matched query took ${slow} ms`);
  assert.equal(events()[0]?.fault, undefined);
  assert.equal(events()[1]?.fault, "delayed 120 ms");
});

test("a fail rule never runs the statement and leaves the session consistent", async (t) => {
  const { client, faults, log, events } = await setUp(t);
  const db = await client();
  faults.add({ action: "fail", match: "UPDATE accounts" });
  const injected = { message: INJECTED_MESSAGE, code: "XX000" };
  await assert.rejects(db.query("UPDATE accounts SET a = 1"), injected);
  await assert.rejects(db.query("UPDATE accounts SET a = $1", [1]), injected);

  await db.query("BEGIN");
  await assert.rejects(db.query("UPDATE accounts SET a = $1", [1]), injected);
  await assert.rejects(
    db.query("SELECT 1"),
    { code: "25P02" },
    "the real transaction is aborted",
  );
  await db.query("ROLLBACK");
  assert.equal((await db.query("SELECT 1 AS value")).rows.length, 1);
  assert.equal(
    log.some((sql) => sql.includes("accounts")),
    false,
  );
  assert.equal(events().filter((event) => event.fault === "failed").length, 3);
});

test("copy from stdin does not lose track of later queries", async (t) => {
  const { port, events } = await setUp(t);
  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  let received = "";
  socket.on("data", (chunk) => {
    received += chunk.toString("latin1");
  });
  const startup = Buffer.from("\0\0\0\0\0\x03\0\0user\0me\0\0", "latin1");
  startup.writeUInt32BE(startup.length);
  socket.write(startup);
  await until(() => received.includes("Z"), "ready");
  received = "";
  // Extended protocol: this Sync is ignored by the server because the copy has begun.
  socket.write(
    Buffer.concat([
      message("P", "", "COPY t FROM STDIN", Buffer.alloc(2)),
      message("B", "", "", Buffer.alloc(6)),
      message("E", "", Buffer.alloc(4)),
      message("S"),
    ]),
  );
  await until(() => received.includes("G"), "copy start");
  socket.write(
    Buffer.concat([
      message("d", Buffer.from("1\n2\n")),
      message("c"),
      message("S"),
    ]),
  );
  await until(() => received.includes("COPY 2"), "copy end");
  socket.write(message("Q", "SELECT 9"));
  await until(() => received.includes("SELECT 1\0"), "next query");
  await until(
    () => events().every((event) => event.duration !== null),
    "events",
  );
  assert.deepEqual(
    events().map(({ text, rows }) => [text, rows]),
    [
      ["COPY t FROM STDIN", 2],
      ["SELECT 9", 1],
    ],
  );
});

test("an encryption request is declined so that the queries stay readable", async (t) => {
  const { port } = await setUp(t);
  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  const request = Buffer.alloc(8);
  request.writeUInt32BE(8, 0);
  request.writeUInt32BE(SSL_REQUEST, 4);
  socket.write(request);
  const [answer] = await once(socket, "data");
  assert.equal(String(answer), "N");
});

test("passwords pass through and are not recorded", async (t) => {
  const { client, events, port } = await setUp(t, { password: "hunter2" });
  const db = await client({ password: "hunter2" });
  await db.query("SELECT 1");
  assert.doesNotMatch(JSON.stringify(events()), /hunter2/);
  const wrong = new pg.Client({
    host: "127.0.0.1",
    port,
    user: "me",
    password: "nope",
  });
  await assert.rejects(wrong.connect(), /password authentication failed/);
});

test("without values only shapes are kept", async (t) => {
  const { client, events } = await setUp(t, { keepValues: false });
  const db = await client();
  await db.query("SELECT 'secret' AS value");
  await db.query("SELECT $1 AS value", ["secret"]);
  assert.doesNotMatch(JSON.stringify(events()), /secret/);
  assert.equal(events()[0]?.text, "SELECT ? AS value");
});

test("queries that never finish are closed with the connection", async (t) => {
  const { client, events } = await setUp(t);
  const db = await client();
  const pending = db.query("SELECT pg_sleep(3)").catch((error: Error) => error);
  await until(() => events().length === 1, "query");
  (
    db as unknown as { connection: { stream: { destroy(): void } } }
  ).connection.stream.destroy();
  assert.ok((await pending) instanceof Error);
  await until(() => events()[0]?.duration !== null, "end of the query");
  assert.equal(events()[0]?.error, "connection closed");
});

test("a stream that is not Postgres is forwarded and no longer recorded", async (t) => {
  const { port, warnings } = await setUp(t);
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  socket.write("GET / HTTP/1.1\r\n\r\n");
  await until(() => warnings.length === 1, "warning");
  assert.match(warnings[0] ?? "", /no longer recorded/);
});

test("an unreachable database closes the connection instead of hanging", async (t) => {
  const port = await serve(
    t,
    createPgProxy({
      recorder: new Recorder(),
      faults: new FaultRules(),
      target: { host: "127.0.0.1", port: 1 },
      keepValues: true,
      warn: () => {},
    }),
  );
  const db = new pg.Client({ host: "127.0.0.1", port, user: "me" });
  await assert.rejects(db.connect());
});

test("error fields are read by their code", () => {
  const body = Buffer.from("SERROR\0C23505\0Mduplicate key\0\0");
  assert.deepEqual(parseError(body), {
    code: "23505",
    message: "duplicate key",
  });
});
