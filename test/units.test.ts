import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import {
  busyTime,
  describe as detail,
  diffRequests,
  groupEvents,
} from "../src/analyze.ts";
import { parseCommand, UsageError } from "../src/args.ts";
import { FaultRules } from "../src/faults.ts";
import { clean, formatDiff, formatRequest, painter } from "../src/format.ts";
import { SerialGate } from "../src/gate.ts";
import { choosePort, isFree, listen, track } from "../src/net.ts";
import {
  findVariable,
  parsePostgresUrl,
  parseRedisUrl,
} from "../src/targets.ts";
import type { CaptureEvent, RequestRecord } from "../src/types.ts";

let nextId = 1;
function event(
  shape: string,
  params: string[] = [],
  more: Partial<CaptureEvent> = {},
): CaptureEvent {
  return {
    id: nextId++,
    source: "postgres",
    text: shape,
    shape,
    params,
    start: 0,
    duration: 2,
    requestId: 1,
    confidence: "exact",
    via: "serial",
    candidates: 1,
    ...more,
  };
}

function request(
  id: number,
  events: CaptureEvent[],
  url = "/orders",
): RequestRecord {
  return {
    id,
    method: "GET",
    url,
    traceId: "0".repeat(32),
    startedAt: "2026-01-01T00:00:00.000Z",
    start: 0,
    queued: 0,
    firstByte: 1,
    duration: 50,
    status: 200,
    bytes: 0,
    exclusive: true,
    events,
    dropped: 0,
  };
}

test("grouping flags repeated shapes from the threshold on", () => {
  const four = Array.from({ length: 4 }, (_, i) =>
    event("SELECT a WHERE id = ?", [String(i)]),
  );
  assert.equal(groupEvents(four, 5)[0]?.repeated, false);
  const five = [...four, event("SELECT a WHERE id = ?", ["0"])];
  const [group] = groupEvents(five, 5);
  assert.equal(group?.repeated, true);
  assert.equal(group?.count, 5);
  assert.equal(group?.distinct, 4);
  assert.equal(group?.time, 10);
});

test("transaction control, pings and connection set-up are never an N+1", () => {
  const many = (shape: string, source: CaptureEvent["source"] = "postgres") =>
    groupEvents(
      Array.from({ length: 9 }, () => event(shape, [], { source })),
      5,
    )[0]?.repeated;
  assert.equal(many("BEGIN"), false);
  assert.equal(many("SELECT ?"), false);
  assert.equal(many("PING", "redis"), false);
  for (const shape of ["HELLO * AUTH ***", "AUTH ***", "CLIENT SETINFO ..."])
    assert.equal(many(shape, "redis"), false, shape);
  // What asyncpg sends each time a connection goes back to its pool.
  assert.equal(
    many("SELECT pg_advisory_unlock_all(); CLOSE ALL; UNLISTEN *; RESET ALL"),
    false,
  );
  assert.equal(many("SET user:* ...", "redis"), true);
  assert.equal(many("SELECT ? FROM t"), true);
});

test("overlapping calls are counted once in the busy time", () => {
  const spans = [
    event("a", [], { start: 0, duration: 10 }),
    event("b", [], { start: 5, duration: 10 }),
    event("c", [], { start: 6, duration: 1 }),
    event("d", [], { start: 30, duration: 5 }),
  ];
  assert.equal(busyTime(spans), 20);
});

test("a diff lists added, removed and changed shapes", () => {
  const a = request(1, [
    event("list"),
    ...Array.from({ length: 6 }, () => event("one")),
    event("old"),
  ]);
  const b = request(
    2,
    [event("list"), event("one"), event("new")],
    "/orders?fixed=1",
  );
  const diff = diffRequests(a, b, 5);
  assert.equal(diff.sameRequest, true);
  assert.equal(diff.sameCalls, false);
  assert.deepEqual(
    diff.rows.map(({ shape, status, countA, countB }) => [
      shape,
      status,
      countA,
      countB,
    ]),
    [
      ["new", "added", 0, 1],
      ["old", "removed", 1, 0],
      ["one", "changed", 6, 1],
      ["list", "same", 1, 1],
    ],
  );
  assert.equal(diffRequests(a, a, 5).sameCalls, true);
  const text = formatDiff(diff, painter(false));
  assert.match(text, /~ 6 -> 1/);
});

test("the text report shows the waterfall and cannot carry escape codes", () => {
  const evil = event("SELECT \u001b[2J1", [], { error: "boom\u0007" });
  const text = formatRequest(detail(request(1, [evil]), 5), painter(false));
  assert.match(text, /Waterfall/);
  assert.match(text, /exact/);
  assert.match(text, /boom/);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is tested
  assert.doesNotMatch(text, /[\u001b\u0007]/);
  assert.equal(clean("a\n\tb"), "a b");
});

test("fault rules match text and regular expressions and count hits", () => {
  const rules = new FaultRules();
  rules.add({ action: "delay", ms: 100, match: "FROM orders" });
  rules.add({ action: "delay", ms: 50, match: "/^select/i" });
  const failing = rules.add({
    action: "fail",
    match: "/orders WHERE id = \\$1$/",
  });
  assert.equal(rules.check("DELETE FROM users"), null);
  assert.deepEqual(rules.check("select 1 from ORDERS"), {
    delay: 150,
    fail: false,
    label: "delayed 100 ms, delayed 50 ms",
  });
  assert.equal(rules.check("SELECT * FROM orders WHERE id = $1")?.fail, true);
  assert.deepEqual(
    rules.list().map((rule) => rule.hits),
    [2, 2, 1],
  );
  assert.equal(rules.remove(failing.id), true);
  assert.equal(rules.remove(failing.id), false);
});

test("bad fault rules are rejected", () => {
  const rules = new FaultRules();
  assert.throws(() => rules.add({ action: "fail", match: " " }), /empty/);
  assert.throws(() => rules.add({ action: "delay", match: "x" }), /between/);
  assert.throws(() => rules.add({ action: "drop", match: "x" }), /action/);
  assert.throws(
    () => rules.add({ action: "fail", match: "/(/" }),
    /regular expression/i,
  );
  assert.deepEqual(rules.list(), []);
});

test("database urls are rewritten to the proxy and keep everything else", () => {
  const target = parsePostgresUrl(
    "postgresql://me:p%40ss:w@rd@db.local:6000/shop?sslmode=prefer&x=1",
  );
  assert.ok(target.ok);
  assert.deepEqual(target.address, { host: "db.local", port: 6000 });
  assert.equal(
    target.rewrite(7000),
    "postgresql://me:p%40ss:w@rd@127.0.0.1:7000/shop?sslmode=disable&x=1",
  );

  const asyncpg = parsePostgresUrl("postgresql+asyncpg://u@[::1]/db");
  assert.ok(asyncpg.ok);
  assert.deepEqual(asyncpg.address, { host: "::1", port: 5432 });
  assert.equal(asyncpg.rewrite(1), "postgresql+asyncpg://u@127.0.0.1:1/db");

  const redis = parseRedisUrl("redis://:pw@cache/2");
  assert.ok(redis.ok);
  assert.equal(redis.rewrite(9), "redis://:pw@127.0.0.1:9/2");
});

test("urls that cannot be proxied say why", () => {
  const reason = (target: ReturnType<typeof parseRedisUrl>) =>
    target.ok ? "" : target.reason;
  assert.match(
    reason(parsePostgresUrl("postgres://db/x?sslmode=require")),
    /TLS/,
  );
  assert.match(reason(parsePostgresUrl("mysql://db/x")), /not supported/);
  assert.match(reason(parsePostgresUrl("postgres://a,b/x")), /single host/);
  assert.match(
    reason(parsePostgresUrl("postgres:///x?host=/tmp")),
    /Unix sockets/,
  );
  assert.match(reason(parseRedisUrl("rediss://cache")), /TLS/);
});

test("the environment wins over the env file", (t) => {
  const file = new URL("./fixtures/app.env", import.meta.url).pathname.replace(
    /^\/([A-Z]:)/i,
    "$1",
  );
  assert.deepEqual(findVariable("DATABASE_URL", {}, file), {
    value: "postgres://file@localhost/db",
    from: file,
  });
  assert.equal(
    findVariable("DATABASE_URL", { DATABASE_URL: "postgres://env/db" }, file)
      ?.from,
    "environment",
  );
  assert.equal(findVariable("REDIS_URL", {}, file), null);
  assert.equal(findVariable("DATABASE_URL", {}, "missing.env"), null);
  t.diagnostic("read test/fixtures/app.env");
});

test("the app gets a port that nobody uses and that the system does not hand out", async (t) => {
  // Fixed ports: a neighbour that listens on one address only counts as well.
  for (const [port, host] of [
    [18380, "127.0.0.1"],
    [18381, "0.0.0.0"],
  ] as const) {
    const neighbour = createServer();
    t.after(track(neighbour));
    await listen(neighbour, port, host);
    assert.equal(await isFree(port), false, host);
  }
  assert.equal(await isFree(18383), true);
  // 18380 and 18381 are taken and 18382 is to be avoided, wherever the search starts.
  for (let i = 0; i < 10; i++)
    assert.equal(await choosePort([18382], 18380, 4), 18383);
  await assert.rejects(choosePort([], 18380, 2), /--app-port/);

  const chosen = await choosePort([]);
  assert.ok(chosen >= 20_000 && chosen < 24_000, String(chosen));
});

test("run flags are parsed and checked", () => {
  const command = parseCommand([
    "run",
    "--serial",
    "--delay",
    "200:orders",
    "--fail",
    "/a:b/",
    "--port",
    "18310",
    "--",
    "npm",
    "run",
    "dev",
    "--serial",
  ]);
  assert.ok(command.name === "run");
  assert.equal(command.options.command, "npm");
  assert.deepEqual(command.options.args, ["run", "dev", "--serial"]);
  assert.equal(command.options.serial, true);
  assert.equal(command.options.port, 18310);
  assert.deepEqual(
    command.options.faults
      .list()
      .map(({ action, ms, match }) => [action, ms, match]),
    [
      ["delay", 200, "orders"],
      ["fail", 0, "/a:b/"],
    ],
  );
});

test("usage errors are explained", () => {
  const cases: [string[], RegExp][] = [
    [["run"], /no command given/],
    [["run", "npm", "start"], /put "--" before/],
    [["run", "--port", "99999", "--", "x"], /--port must be/],
    [["run", "--port", "18301", "--", "x"], /must be different/],
    [["run", "--delay", "orders", "--", "x"], /--delay needs/],
    [["run", "--fail", "/(/", "--", "x"], /--fail/],
    [["run", "--nope", "--", "x"], /nope/],
    [["show"], /show <id>/],
    [["diff", "1", "x"], /request id/],
    [["dance"], /unknown command/],
  ];
  for (const [argv, expected] of cases) {
    assert.throws(
      () => parseCommand(argv),
      (error) => error instanceof UsageError && expected.test(error.message),
      argv.join(" "),
    );
  }
});

test("the gate lets one request through at a time, in order", async () => {
  const gate = new SerialGate(true);
  const order: string[] = [];
  const first = await gate.acquire("a");
  const enter = async (name: string) => {
    const pass = await gate.acquire(name);
    order.push(name);
    return pass;
  };
  const second = enter("b");
  const third = enter("c");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, []);
  first.release();
  const pass = await second;
  assert.equal(pass.exclusive, true);
  assert.deepEqual(order, ["b"]);
  pass.release();
  pass.release();
  (await third).release();
  assert.deepEqual(order, ["b", "c"]);
});

test("waiting in a long queue is fine as long as every request finishes", async () => {
  const gate = new SerialGate(true, 60);
  const passes = await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      const pass = await gate.acquire(String(i));
      await new Promise((resolve) => setTimeout(resolve, 10));
      pass.release();
      return pass.exclusive;
    }),
  );
  assert.ok(passes.every(Boolean));
});

test("the gate cannot deadlock", async () => {
  const gate = new SerialGate(true, 30);
  const holder = await gate.acquire("a");
  const nested = await gate.acquire("a");
  assert.equal(
    nested.exclusive,
    false,
    "a call made by the running request passes",
  );
  const late = await gate.acquire("b");
  assert.equal(late.exclusive, false, "a request behind one that hangs passes");

  const aborted = new AbortController();
  const waiting = gate.acquire("c", aborted.signal);
  aborted.abort();
  assert.equal((await waiting).exclusive, false);

  const queued = gate.acquire("d");
  gate.enabled = false;
  assert.equal((await queued).exclusive, false);
  late.release();
  holder.release();
});
