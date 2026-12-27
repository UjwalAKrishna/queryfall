import assert from "node:assert/strict";
import { test } from "node:test";
import { Redis } from "ioredis";
import pg from "pg";
import { FaultRules } from "../src/faults.ts";
import { createPgProxy } from "../src/pg/proxy.ts";
import { INJECTED_MESSAGE } from "../src/pg/session.ts";
import { Recorder } from "../src/recorder.ts";
import { createRedisProxy } from "../src/redis/proxy.ts";
import { parsePostgresUrl, parseRedisUrl } from "../src/targets.ts";
import { serve } from "./helpers/tools.ts";

// The behaviour the fakes imitate, checked against the real servers. CI sets both variables.
const { TEST_DATABASE_URL = "", TEST_REDIS_URL = "" } = process.env;

test("real Postgres", { skip: TEST_DATABASE_URL === "" }, async (t) => {
  const target = parsePostgresUrl(TEST_DATABASE_URL);
  assert.ok(target.ok);
  const recorder = new Recorder();
  const faults = new FaultRules();
  const warn = (text: string) => assert.fail(text);
  const proxy = createPgProxy({
    recorder,
    faults,
    target: target.address,
    keepValues: true,
    warn,
  });
  const db = new pg.Client(target.rewrite(await serve(t, proxy)));
  db.on("error", () => {});
  await db.connect();
  t.after(() => db.end().catch(() => {}));
  const last = () => recorder.unattributed().at(-1);

  await db.query("CREATE TEMP TABLE things (id int PRIMARY KEY, name text)");
  await db.query(
    "INSERT INTO things SELECT n, 'thing ' || n FROM generate_series(1, 3000) n",
  );
  assert.equal(last()?.rows, 3000);
  const { rows } = await db.query(
    "SELECT * FROM things WHERE id <= $1 ORDER BY id",
    [2500],
  );
  assert.equal(rows.length, 2500);
  assert.deepEqual([last()?.rows, last()?.params], [2500, ["2500"]]);

  await assert.rejects(
    db.query("SELECT * FROM no_such_table WHERE id = $1", [1]),
    { code: "42P01" },
  );
  assert.match(last()?.error ?? "", /^42P01 /);
  await assert.rejects(db.query("INSERT INTO things VALUES ($1, 'x')", [1]), {
    code: "23505",
  });
  assert.match(last()?.error ?? "", /^23505 /);

  const rule = faults.add({ action: "fail", match: "UPDATE things" });
  for (const values of [undefined, ["renamed"]]) {
    const sql = `UPDATE things SET name = ${values ? "$1" : "'renamed'"}`;
    await assert.rejects(db.query(sql, values), { message: INJECTED_MESSAGE });
    await db.query("BEGIN");
    await assert.rejects(db.query(sql, values), { message: INJECTED_MESSAGE });
    await assert.rejects(db.query("SELECT 1"), { code: "25P02" });
    await db.query("ROLLBACK");
  }
  faults.remove(rule.id);
  const renamed = await db.query(
    "SELECT count(*)::int AS n FROM things WHERE name = 'renamed'",
  );
  assert.equal(renamed.rows[0].n, 0);

  for (const id of [1, 2, 3]) {
    const found = await db.query({
      name: "one",
      text: "SELECT name FROM things WHERE id = $1",
      values: [id],
    });
    assert.equal(found.rows[0].name, `thing ${id}`);
    assert.deepEqual(last()?.params, [String(id)]);
  }
  assert.ok(recorder.unattributed().every((event) => event.duration !== null));
});

test("real Redis", { skip: TEST_REDIS_URL === "" }, async (t) => {
  const target = parseRedisUrl(TEST_REDIS_URL);
  assert.ok(target.ok);
  const recorder = new Recorder();
  const faults = new FaultRules();
  const warn = (text: string) => assert.fail(text);
  const proxy = createRedisProxy({
    recorder,
    faults,
    target: target.address,
    keepValues: true,
    warn,
  });
  const url = target.rewrite(await serve(t, proxy));
  const redis = new Redis(url);
  t.after(() => redis.disconnect());

  await redis.del("qf:list", "qf:hash", "qf:n");
  await redis.rpush(
    "qf:list",
    ...Array.from({ length: 2000 }, (_, i) => `item ${i}`),
  );
  assert.equal((await redis.lrange("qf:list", 0, -1)).length, 2000);
  await redis.hset("qf:hash", { a: "1", b: "2" });
  assert.deepEqual(await redis.hgetall("qf:hash"), { a: "1", b: "2" });
  const results = await redis
    .multi()
    .incr("qf:n")
    .get("qf:n")
    .hgetall("qf:hash")
    .exec();
  assert.deepEqual(
    results?.map(([error]) => error),
    [null, null, null],
  );

  faults.add({ action: "fail", match: "SET qf:fault" });
  await assert.rejects(redis.set("qf:fault", "1"), /failed on purpose/);
  await assert.rejects(
    redis.multi().set("qf:fault", "1").incr("qf:n").exec(),
    /EXECABORT/,
  );
  assert.equal(await redis.get("qf:fault"), null);
  assert.equal(await redis.get("qf:n"), "1");

  const subscriber = new Redis(url);
  t.after(() => subscriber.disconnect());
  await subscriber.subscribe("qf:news");
  const received = new Promise((resolve) =>
    subscriber.once("message", (_channel, text) => resolve(text)),
  );
  await redis.publish("qf:news", "hello");
  assert.equal(await received, "hello");
  assert.ok(recorder.unattributed().every((event) => event.duration !== null));
});
