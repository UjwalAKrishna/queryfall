/**
 * Real Python client libraries behind the proxies. TEST_PYTHON is the interpreter of a virtual
 * environment with test/python/requirements.txt installed; without it these tests are skipped.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FaultRules } from "../src/faults.ts";
import { createPgProxy } from "../src/pg/proxy.ts";
import { INJECTED_MESSAGE } from "../src/pg/session.ts";
import { Recorder } from "../src/recorder.ts";
import { createRedisProxy } from "../src/redis/proxy.ts";
import { INJECTED_REPLY } from "../src/redis/session.ts";
import type { CaptureEvent } from "../src/types.ts";
import { createFakePostgres, fail } from "./fakes/postgres.ts";
import { createFakeRedis } from "./fakes/redis.ts";
import { find, portsFrom, startShop } from "./helpers/shop.ts";
import { serve } from "./helpers/tools.ts";

const PYTHON = process.env.TEST_PYTHON ?? "";
const options = { skip: PYTHON === "" && "TEST_PYTHON is not set" };
const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const nextPort = portsFrom(18350);

/** Runs test/python/client.py behind both proxies and returns what it printed and what was recorded. */
async function runClient(t: TestContext, name: string) {
  const recorder = new Recorder();
  const faults = new FaultRules();
  faults.add({ action: "fail", match: "FROM broken" });
  faults.add({ action: "fail", match: "GET broken" });
  const warnings: string[] = [];
  const log: string[] = [];
  const shared = {
    recorder,
    faults,
    keepValues: true,
    warn: (text: string) => warnings.push(text),
  };
  const postgres = createFakePostgres({
    password: "secret",
    log,
    handler: (sql, params) => {
      if (/FROM missing/.test(sql))
        fail("42P01", 'relation "missing" does not exist');
      if (/^(?:UPDATE|INSERT)/.test(sql)) return { tag: "UPDATE 1" };
      // psycopg2 puts the values into the text.
      const value = params[0] ?? /^SELECT '?(\w+)/.exec(sql)?.[1] ?? null;
      return { fields: ["value"], rows: [[value]] };
    },
  });
  const redis = createFakeRedis({ password: "secret", log });
  const target = async (server: typeof postgres) => ({
    host: "127.0.0.1",
    port: await serve(t, server),
  });
  const pgProxy = createPgProxy({ ...shared, target: await target(postgres) });
  const redisProxy = createRedisProxy({
    ...shared,
    target: await target(redis),
  });
  const child = spawn(PYTHON, [file("./python/client.py"), name], {
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      DATABASE_URL: `postgres://shop:secret@127.0.0.1:${await serve(t, pgProxy)}/shop`,
      REDIS_URL: `redis://:secret@127.0.0.1:${await serve(t, redisProxy)}/0`,
    },
    timeout: 30_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  assert.deepEqual(warnings, []);
  const events = recorder.unattributed();
  assert.doesNotMatch(JSON.stringify(events), /secret/);
  assert.ok(events.every((event) => event.duration !== null));
  return { seen: JSON.parse(stdout), events, log };
}

const about = (events: CaptureEvent[], text: RegExp) =>
  events.filter((event) => text.test(event.text));

for (const name of ["psycopg", "psycopg2", "pg8000", "asyncpg"]) {
  test(
    `${name}: results, values, errors and fault rules`,
    options,
    async (t) => {
      const { seen, events, log } = await runClient(t, name);
      // psycopg2 is the only one that writes the values into the statement.
      const inline = name === "psycopg2";
      const numbers = [1, 2, 3, 4, 5, 6, 7, 8].map(String);
      assert.equal(seen.plain, "a");
      assert.deepEqual(seen.repeated, numbers);
      assert.equal(seen.updated, 1);
      assert.match(seen.missing, /relation "missing" does not exist/);
      assert.ok(seen.injected.includes(INJECTED_MESSAGE), seen.injected);
      assert.equal(seen.after, "a");
      assert.ok(!log.some((sql) => /broken/.test(sql)), "the statement ran");

      const repeated = about(events, inline ? /^SELECT \d/ : /^SELECT \$1/);
      assert.deepEqual(
        repeated
          .slice(0, 8)
          .map(({ text, params }) =>
            inline ? /\d+/.exec(text)?.[0] : params?.[0],
          ),
        numbers,
      );
      assert.equal(new Set(repeated.map(({ shape }) => shape)).size, 1);
      assert.ok(repeated.every(({ rows, error }) => rows === 1 && !error));
      assert.match(about(events, /FROM missing/)[0]?.error ?? "", /^42P01 /);
      assert.equal(about(events, /FROM broken/)[0]?.error, INJECTED_MESSAGE);
      if (name === "asyncpg") {
        assert.deepEqual(
          about(events, /^INSERT/).map(({ params }) => params?.[0]),
          ["31", "32", "33"],
        );
        return;
      }
      assert.equal(seen.copied, 2);
      assert.equal(about(events, /^COPY/)[0]?.rows, 2);
      const [typed] = about(events, /FROM typed/);
      const values = inline ? typed?.text : typed?.params?.join(" ");
      for (const value of [
        /2026-01-02/,
        /2026-01-02[ T]03:04:05\.000060/,
        /-12345\.0670/,
        /00000000-0000-4000-8000-000000000005/,
      ])
        assert.match(values ?? "", value);
      if (name === "psycopg") {
        assert.deepEqual(seen.pipeline, ["21", "22", "23"]);
        assert.deepEqual(
          repeated.slice(8).map(({ params }) => params?.[0]),
          ["21", "22", "23"],
        );
      }
    },
  );
}

for (const name of ["redis", "redis-resp2"]) {
  test(
    `${name}: pipelines, pub/sub, errors and fault rules`,
    options,
    async (t) => {
      const { seen, events, log } = await runClient(t, name);
      assert.deepEqual(seen, {
        set: true,
        get: "hello wörld",
        none: null,
        "pipeline True": [2, "2", ["hello wörld", null]],
        "pipeline False": [3, "3", ["hello wörld", null]],
        wrong: "value is not an integer or out of range",
        injected: INJECTED_REPLY.replace(/^ERR /, ""),
        message: "hi",
        after: "hello wörld",
      });
      assert.ok(!log.includes("GET broken"), "the command ran");
      const first = events[0]?.text;
      assert.equal(first, name === "redis" ? "HELLO 3 AUTH ***" : "AUTH ***");
      assert.equal(about(events, /^GET nope/)[0]?.result, "nil");
      assert.equal(about(events, /^GET broken/)[0]?.error, INJECTED_REPLY);
      assert.deepEqual(
        about(events, /^(?:MULTI|EXEC|MGET)/).map(({ text }) => text),
        ["MULTI", "MGET a nope", "EXEC", "MGET a nope"],
      );
    },
  );
}

test("redis.asyncio: parallel connections", options, async (t) => {
  const { seen, events } = await runClient(t, "redis-asyncio");
  assert.deepEqual(seen, {
    set: true,
    parallel: [2, 3, 4, 5, 6, 7],
    pipeline: [8, "8"],
  });
  assert.equal(about(events, /^INCRBY n/).length, 7);
  assert.ok(events.every(({ error }) => error === undefined));
});

test(
  "the Python shop: N+1, transaction, outbound call and trace ids",
  options,
  async (t) => {
    const { get, records, finished, log } = await startShop(
      t,
      nextPort,
      ["--serial"],
      [PYTHON, file("../examples/python/app.py")],
    );
    await Promise.all([
      get("/orders"),
      get("/orders?join"),
      get("/checkout", { method: "POST" }),
      get("/traced?id=4"),
    ]);
    await finished(4);
    const slow = find(records(), "/orders");
    assert.deepEqual(
      slow.groups
        .filter((group) => group.repeated)
        .map(({ shape, count, distinct }) => [shape, count, distinct]),
      [["SELECT name FROM customers WHERE id = ?", 12, 12]],
    );
    assert.equal(slow.summary.probable, 0);
    assert.equal(find(records(), "/orders?join").summary.counts.postgres, 1);
    assert.deepEqual(
      find(records(), "/checkout")
        .events.filter(({ source }) => source === "postgres")
        .map(({ shape }) => shape.split(" ")[0]),
      ["BEGIN", "UPDATE", "SELECT", "COMMIT"],
    );
    const traced = find(records(), "/traced?id=4").events[0];
    assert.deepEqual([traced?.via, traced?.params], ["trace", ["4"]]);
    const outbound = records().flatMap(({ events }) =>
      events.filter(({ source }) => source === "http"),
    );
    if (!process.env.TEST_REDIS_URL) assert.equal(outbound.length, 1);
    assert.ok(outbound.every(({ result }) => result === "200"));
    assert.doesNotMatch(log(), /no longer recorded/);
  },
);

test(
  "the Python shop: a fault rule reaches the app as a database error",
  options,
  async (t) => {
    const { records, finished, port } = await startShop(
      t,
      nextPort,
      ["--fail", "UPDATE orders"],
      [PYTHON, file("../examples/python/app.py")],
    );
    const failed = await fetch(`http://localhost:${port}/checkout`, {
      method: "POST",
    });
    assert.equal(failed.status, 500);
    assert.ok((await failed.text()).includes(INJECTED_MESSAGE));
    await finished(1);
    const { events } = find(records(), "/checkout");
    assert.ok(events.some((event) => event.fault));
    assert.ok(events.some(({ text, error }) => text === "ROLLBACK" && !error));
  },
);
