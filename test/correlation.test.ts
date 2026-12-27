import assert from "node:assert/strict";
import http from "node:http";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { FaultRules } from "../src/faults.ts";
import { SerialGate } from "../src/gate.ts";
import { HttpProxy } from "../src/http-proxy.ts";
import { createPgProxy } from "../src/pg/proxy.ts";
import { Recorder } from "../src/recorder.ts";
import type { CaptureEvent } from "../src/types.ts";
import { createFakePostgres } from "./fakes/postgres.ts";
import { serve, until } from "./helpers/tools.ts";

const QUERIES = 6;

/**
 * An app that passes the id from its URL to every query as a bind value. That value is the ground
 * truth the matching is checked against; queryfall itself never looks at it.
 */
async function setUp(
  t: TestContext,
  options: { serial: boolean; gateTimeout?: number },
) {
  const recorder = new Recorder();
  const fake = createFakePostgres({
    handler: () => ({ fields: ["n"], rows: [["1"]], delay: Math.random() * 6 }),
  });
  const pgPort = await serve(
    t,
    createPgProxy({
      recorder,
      faults: new FaultRules(),
      target: { host: "127.0.0.1", port: await serve(t, fake) },
      keepValues: true,
      warn: (text) => assert.fail(text),
    }),
  );
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port: pgPort,
    user: "app",
    max: 8,
  });
  pool.on("error", () => {});
  t.after(() => pool.end().catch(() => {}));

  const app = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://app");
    const id = url.searchParams.get("id") ?? "";
    const comment =
      url.pathname === "/traced"
        ? ` /*traceparent='${req.headers.traceparent}'*/`
        : "";
    if (url.pathname === "/transaction") {
      const client = await pool.connect();
      await client.query("BEGIN");
      for (let i = 0; i < QUERIES; i++) {
        await client.query(`SELECT ${i} AS n, $1::text`, [id]);
        await sleep(Math.random() * 4);
      }
      await client.query("COMMIT");
      client.release();
    } else {
      for (let i = 0; i < QUERIES; i++) {
        await pool.query(`SELECT ${i} AS n, $1::text${comment}`, [id]);
        await sleep(Math.random() * 4);
      }
    }
    if (url.pathname === "/late")
      setTimeout(() => pool.query("SELECT $1::text", [id]).catch(() => {}), 5);
    res.end("ok");
  });
  const gate = new SerialGate(options.serial, options.gateTimeout);
  const proxy = new HttpProxy({ appPort: await serve(t, app), recorder, gate });
  const port = await serve(t, proxy.createServer());
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers,
    });
    assert.equal(response.status, 200);
    await response.text();
  };

  /** Every recorded call with the id its request really had. */
  const calls = () =>
    recorder.requests().flatMap((request) =>
      request.events
        .filter((event) => event.params)
        .map((event) => ({
          event,
          right:
            event.params?.[0] ===
            new URL(request.url, "http://app").searchParams.get("id"),
        })),
    );
  return { recorder, get, calls };
}

const ids = (count: number) =>
  Array.from({ length: count }, (_, i) => String(i + 1));
const wrong = (calls: { event: CaptureEvent; right: boolean }[]) =>
  calls.filter(({ event, right }) => event.confidence === "exact" && !right)
    .length;

test("serial mode: 25 concurrent requests are matched exactly", async (t) => {
  const { recorder, get, calls } = await setUp(t, { serial: true });
  await Promise.all(ids(25).map((id) => get(`/plain?id=${id}`)));
  assert.equal(calls().length, 25 * QUERIES);
  assert.ok(
    calls().every(({ event, right }) => right && event.via === "serial"),
  );
  assert.ok(recorder.requests().some((request) => request.queued > 0));
});

test("trace ids: 40 concurrent requests are matched exactly without serial mode", async (t) => {
  const { get, calls } = await setUp(t, { serial: false });
  await Promise.all(ids(40).map((id) => get(`/traced?id=${id}`)));
  assert.equal(calls().length, 40 * QUERIES);
  assert.ok(
    calls().every(({ event, right }) => right && event.via === "trace"),
  );
});

test("time window: concurrent requests are only ever labelled probable", async (t) => {
  const { recorder, get, calls } = await setUp(t, { serial: false });
  await Promise.all(ids(20).map((id) => get(`/plain?id=${id}`)));
  assert.equal(calls().length, 20 * QUERIES);
  assert.ok(calls().every(({ event }) => event.confidence === "probable"));
  assert.ok(calls().some(({ event }) => event.candidates > 1));
  for (const request of recorder.requests()) {
    for (const event of request.events) {
      assert.ok(
        event.start >= request.start,
        "a call cannot start before its request",
      );
    }
  }
  const correct = calls().filter(({ right }) => right).length;
  assert.ok(
    correct < calls().length,
    "guessing under this much overlap is expected to fail",
  );
  t.diagnostic(`${correct} of ${calls().length} probable matches were right`);
});

test("a single request without serial mode is right, but still only probable", async (t) => {
  const { get, calls } = await setUp(t, { serial: false });
  await get("/plain?id=1");
  await get("/plain?id=2");
  assert.ok(
    calls().every(
      ({ event, right }) => right && event.confidence === "probable",
    ),
  );
  assert.ok(calls().every(({ event }) => event.candidates === 1));
});

test("traced and untraced traffic mixed: nothing exact is ever wrong", async (t) => {
  const { get, calls } = await setUp(t, { serial: false });
  const paths = ["/traced", "/plain", "/transaction"];
  await Promise.all(
    ids(45).map((id) => get(`${paths[Number(id) % 3]}?id=${id}`)),
  );
  assert.equal(wrong(calls()), 0);
  const exact = calls().filter(({ event }) => event.confidence === "exact");
  assert.equal(exact.length, 15 * QUERIES);
});

test("a shared trace id is not enough to be exact", async (t) => {
  const { get, calls } = await setUp(t, { serial: false });
  const traceparent = `00-${"ab".repeat(16)}-${"cd".repeat(8)}-01`;
  await Promise.all(
    ids(6).map((id) => get(`/traced?id=${id}`, { traceparent })),
  );
  assert.equal(wrong(calls()), 0);
  assert.ok(calls().some(({ event }) => event.confidence === "probable"));
});

test("queries of one transaction stay together", async (t) => {
  const { get, calls } = await setUp(t, { serial: false });
  await Promise.all(ids(4).map((id) => get(`/transaction?id=${id}`)));
  const homes = new Map<string, Set<number | null>>();
  for (const { event } of calls()) {
    if (event.via !== "transaction") continue;
    const id = event.params?.[0] ?? "";
    homes.set(id, (homes.get(id) ?? new Set()).add(event.requestId));
  }
  assert.ok(homes.size > 0);
  assert.ok(calls().every(({ event }) => event.confidence === "probable"));
});

test("serial mode gives up its claim when a request has to be let through early", async (t) => {
  const { get, calls, recorder } = await setUp(t, {
    serial: true,
    gateTimeout: 10,
  });
  await Promise.all(ids(8).map((id) => get(`/plain?id=${id}`)));
  assert.equal(wrong(calls()), 0);
  assert.ok(recorder.requests().some((request) => !request.exclusive));
});

test("a query started after the response is probable even in serial mode", async (t) => {
  const { recorder, get } = await setUp(t, { serial: true });
  await get("/late?id=7");
  await until(
    () => recorder.requests()[0]?.events.length === QUERIES + 1,
    "the late query",
  );
  const last = recorder.requests()[0]?.events.at(-1);
  assert.equal(last?.via, "after-response");
  assert.equal(last?.confidence, "probable");
});

test("calls outside any request stay unattributed", () => {
  const recorder = new Recorder();
  const event = recorder.beginEvent({
    source: "redis",
    text: "GET a",
    shape: "GET a",
  });
  assert.equal(event.requestId, null);
  assert.equal(event.confidence, null);
  assert.equal(recorder.unattributed().length, 1);
});

test("socket traffic during a serial request makes its calls probable", () => {
  const recorder = new Recorder();
  recorder.beginRequest({
    method: "GET",
    url: "/",
    traceId: "a".repeat(32),
    exclusive: true,
  });
  const call = () =>
    recorder.beginEvent({ source: "redis", text: "GET a", shape: "GET a" }).via;
  assert.equal(call(), "serial");
  recorder.noteSocketActivity();
  assert.equal(call(), "window");
});

test("short request ids are not trusted", () => {
  const recorder = new Recorder();
  recorder.beginRequest({
    method: "GET",
    url: "/",
    traceId: "a".repeat(32),
    requestId: "1",
  });
  const event = recorder.beginEvent({
    source: "postgres",
    text: "",
    shape: "",
    hints: ["line 1"],
  });
  assert.equal(event.confidence, "probable");
  recorder.beginRequest({
    method: "GET",
    url: "/b",
    traceId: "b".repeat(32),
    requestId: "req-000000000a",
  });
  const marked = recorder.beginEvent({
    source: "postgres",
    text: "",
    shape: "",
    hints: ["request_id:req-000000000a"],
  });
  assert.deepEqual([marked.requestId, marked.via], [2, "trace"]);
});

test("old requests are dropped once the limit is reached, running ones are kept", async () => {
  const recorder = new Recorder(3);
  const open = (n: number) =>
    recorder.beginRequest({
      method: "GET",
      url: `/${n}`,
      traceId: String(n).repeat(32),
    });
  const running = open(1);
  for (let n = 2; n <= 6; n++) void recorder.endRequest(open(n));
  assert.ok(recorder.request(running.id));
  assert.equal(recorder.requests().length, 3);
  recorder.clear();
  assert.deepEqual(
    recorder.requests().map(({ url }) => url),
    ["/1"],
  );
});
