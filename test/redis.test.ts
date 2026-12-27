import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Redis } from "ioredis";
import { FaultRules } from "../src/faults.ts";
import { Recorder } from "../src/recorder.ts";
import {
  CommandParser,
  encodeCommand,
  type Reply,
  ReplyParser,
} from "../src/redis/protocol.ts";
import { createRedisProxy } from "../src/redis/proxy.ts";
import { describeCommand } from "../src/redis/session.ts";
import { createFakeRedis } from "./fakes/redis.ts";
import { serve, until } from "./helpers/tools.ts";

async function setUp(
  t: TestContext,
  options: { password?: string; resp2Only?: boolean } = {},
) {
  const log: string[] = [];
  const recorder = new Recorder();
  const faults = new FaultRules();
  const target = {
    host: "127.0.0.1",
    port: await serve(t, createFakeRedis({ log, ...options })),
  };
  const port = await serve(
    t,
    createRedisProxy({
      recorder,
      faults,
      target,
      keepValues: true,
      warn: () => {},
    }),
  );
  const client = () => {
    const redis = new Redis({
      host: "127.0.0.1",
      port,
      retryStrategy: () => null,
      ...(options.password ? { password: options.password } : {}),
    });
    redis.on("error", () => {});
    t.after(() => redis.disconnect());
    return redis;
  };
  /** Without the commands the client library sends to set up a connection. */
  const events = () =>
    recorder
      .unattributed()
      .filter((event) => !/^(?:INFO|CLIENT|HELLO|AUTH)/.test(event.text));
  return { recorder, faults, log, client, events };
}

test("commands are found however the stream is split", () => {
  const stream = Buffer.concat([
    encodeCommand("SET", "key", "a\r\nb"),
    Buffer.from("PING hello\r\n"),
    encodeCommand("GET", ""),
  ]);
  for (let size = 1; size <= stream.length; size++) {
    const parser = new CommandParser();
    const raw: Buffer[] = [];
    const commands: string[][] = [];
    for (let at = 0; at < stream.length; at += size) {
      for (const command of parser.push(stream.subarray(at, at + size))) {
        raw.push(command.raw);
        commands.push(command.args.map(String));
      }
    }
    assert.deepEqual(commands, [
      ["SET", "key", "a\r\nb"],
      ["PING", "hello"],
      ["GET", ""],
    ]);
    assert.deepEqual(Buffer.concat(raw), stream);
  }
});

test("replies of every RESP2 and RESP3 type are counted however they are split", () => {
  const replies = [
    "+OK\r\n",
    "-ERR no\r\n",
    ":12\r\n",
    "$3\r\na\r\n\r\n",
    "$-1\r\n",
    "$0\r\n\r\n",
    "*0\r\n",
    "*-1\r\n",
    "*2\r\n*1\r\n+x\r\n$1\r\ny\r\n",
    "%1\r\n+k\r\n*2\r\n:1\r\n:2\r\n",
    ">2\r\n+message\r\n+hi\r\n",
    "|1\r\n+ttl\r\n:9\r\n$2\r\nok\r\n",
    "~1\r\n#t\r\n",
    "_\r\n",
    ",1.5\r\n",
    "=5\r\ntxt:a\r\n",
    "(123\r\n",
  ];
  const stream = Buffer.from(replies.join(""));
  for (let size = 1; size <= stream.length; size++) {
    const parser = new ReplyParser();
    const found: Reply[] = [];
    const ends: number[] = [];
    for (let at = 0; at < stream.length; at += size) {
      for (const reply of parser.push(stream.subarray(at, at + size))) {
        found.push(reply);
        ends.push(at + reply.end);
      }
    }
    let end = 0;
    assert.deepEqual(
      ends,
      replies.map((reply) => (end += reply.length)),
      `chunks of ${size}`,
    );
    assert.deepEqual(
      found.map((reply) => reply.bytes),
      replies.map((reply) => reply.length),
    );
    assert.deepEqual(found.map((reply) => reply.nil).indexOf(true), 4);
  }
});

for (const resp2Only of [false, true]) {
  test(`commands are recorded with their results (RESP${resp2Only ? 2 : 3})`, async (t) => {
    const { client, events } = await setUp(t, { resp2Only });
    const redis = client();
    await redis.set("user:1", "Ada Lovelace");
    assert.equal(await redis.get("user:1"), "Ada Lovelace");
    assert.equal(await redis.get("user:2"), null);
    await redis.set("word", "x");
    await assert.rejects(redis.incr("word"), /not an integer/);
    assert.deepEqual(
      events().map(({ text, result, error }) => [text, result, error]),
      [
        ['SET user:1 "Ada Lovelace"', undefined, undefined],
        ["GET user:1", undefined, undefined],
        ["GET user:2", "nil", undefined],
        ["SET word x", undefined, undefined],
        ["INCR word", undefined, "ERR value is not an integer or out of range"],
      ],
    );
  });
}

test("pipelines and transactions keep replies and commands in step", async (t) => {
  const { client, events } = await setUp(t);
  const redis = client();
  const results = await redis
    .pipeline()
    .set("a", "1")
    .incr("a")
    .get("a")
    .mget("a", "b")
    .exec();
  assert.deepEqual(
    results?.map(([, value]) => value),
    ["OK", 2, "2", ["2", null]],
  );
  const transaction = await redis.multi().incr("a").get("a").exec();
  assert.deepEqual(
    transaction?.map(([, value]) => value),
    [3, "3"],
  );
  assert.equal(events().length, 8);
  assert.ok(
    events().every(
      (event) => event.duration !== null && event.error === undefined,
    ),
  );
});

test("fault rules delay and fail commands without running them", async (t) => {
  const { client, faults, events, log } = await setUp(t);
  const redis = client();
  await redis.set("cart:1", "old");
  faults.add({ action: "fail", match: "SET cart:" });
  faults.add({ action: "delay", ms: 100, match: "GET cart:" });
  const results = await redis
    .pipeline()
    .get("x")
    .set("cart:1", "new")
    .get("y")
    .exec();
  assert.equal(results?.[0]?.[0], null);
  assert.match(String(results?.[1]?.[0]), /failed on purpose/);
  assert.equal(results?.[2]?.[1], null);
  const started = performance.now();
  assert.equal(await redis.get("cart:1"), "old");
  assert.ok(performance.now() - started >= 90);
  assert.equal(log.includes("SET cart:1 new"), false);
  assert.equal(events().at(-1)?.fault, "delayed 100 ms");
});

test("a failed command aborts the surrounding transaction, as a real error would", async (t) => {
  const { client, faults } = await setUp(t);
  const redis = client();
  faults.add({ action: "fail", match: "INCR stock" });
  await assert.rejects(
    redis.multi().incr("stock").set("sold", "1").exec(),
    /EXECABORT/,
  );
  assert.equal(await redis.get("sold"), null);
});

for (const resp2Only of [false, true]) {
  test(`pub/sub connections keep working and stop being recorded (RESP${resp2Only ? 2 : 3})`, async (t) => {
    const { client, events } = await setUp(t, { resp2Only });
    const subscriber = client();
    const messages: string[] = [];
    subscriber.on("message", (channel, text) =>
      messages.push(`${channel}:${text}`),
    );
    await subscriber.subscribe("news");
    const publisher = client();
    await publisher.publish("news", "one");
    await publisher.publish("news", "two");
    await until(() => messages.length === 2, "messages");
    assert.deepEqual(messages, ["news:one", "news:two"]);
    assert.deepEqual(
      events().map((event) => event.text),
      ["SUBSCRIBE news", "PUBLISH news one", "PUBLISH news two"],
    );
  });
}

test("passwords are never recorded", async (t) => {
  const { client, recorder } = await setUp(t, { password: "hunter2" });
  assert.equal(await client().get("a"), null);
  assert.doesNotMatch(JSON.stringify(recorder.unattributed()), /hunter2/);
  const text = (...args: string[]) =>
    describeCommand(
      args.map((arg) => Buffer.from(arg)),
      true,
    );
  assert.equal(
    text("HELLO", "3", "AUTH", "user", "hunter2"),
    "HELLO 3 AUTH ***",
  );
  assert.equal(text("auth", "hunter2"), "AUTH ***");
  assert.equal(
    text("CONFIG", "SET", "requirepass", "hunter2"),
    "CONFIG SET ***",
  );
});
