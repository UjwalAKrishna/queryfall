import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createShopDatabase } from "../examples/shop/database.ts";
import type { RequestDetail, RequestDiff } from "../src/types.ts";
import { createFakeRedis } from "./fakes/redis.ts";
import { serve, until } from "./helpers/tools.ts";

const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const CLI = file("../src/cli.ts");
const SHOP = file("../examples/shop/app.js");

const clean = () => {
  const env = { ...process.env, NO_COLOR: "1" };
  for (const name of [
    "DATABASE_URL",
    "REDIS_URL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
  ]) {
    delete (env as NodeJS.ProcessEnv)[name];
  }
  return env as NodeJS.ProcessEnv;
};

/**
 * A port for the CLI to listen on. "Any free port" would come from the range that outgoing
 * connections use, so another test could take it before the CLI does.
 */
let lastPort = 18309;
const nextPort = () => ++lastPort;

/** Runs the CLI to its end without blocking the servers in this process. */
async function cli(args: string[], env = clean(), cwd = process.cwd()) {
  const child = spawn(process.execPath, [CLI, ...args], { env, cwd });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(child, "close");
  return { code: code as number, stdout, stderr };
}

/** Ends the process and everything it started. */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32")
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
  else child.kill("SIGTERM");
}

/**
 * Starts the example shop behind the CLI. TEST_DATABASE_URL and TEST_REDIS_URL select real
 * servers, as CI does; without them the in-repo fakes are used.
 */
async function startShop(t: TestContext, flags: string[] = []) {
  const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
  const rates = createServer((_req, res) => res.end('{"rate":1.09}'));
  const env = clean();
  env.RATES_URL = `http://127.0.0.1:${await serve(t, rates)}`;
  env.DATABASE_URL =
    TEST_DATABASE_URL ??
    `postgres://shop:secret@127.0.0.1:${await serve(t, createShopDatabase(1))}/shop`;
  env.REDIS_URL =
    TEST_REDIS_URL ?? `redis://127.0.0.1:${await serve(t, createFakeRedis())}`;
  const port = nextPort();
  const uiPort = nextPort();
  const child = spawn(
    process.execPath,
    [
      CLI,
      "run",
      "--json",
      "--port",
      `${port}`,
      "--ui-port",
      `${uiPort}`,
      ...flags,
      "--",
      process.execPath,
      SHOP,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => killTree(child));
  let out = "";
  let log = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  await until(
    () => log.includes("shop listening") || child.exitCode !== null,
    `the shop: ${log}`,
    20_000,
  );
  assert.equal(child.exitCode, null, log);
  const get = async (url: string, init?: RequestInit) => {
    const response = await fetch(`http://localhost:${port}${url}`, init);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return body;
  };
  const records = () =>
    out
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RequestDetail);
  const finished = (count: number) =>
    until(() => records().length >= count, `${count} records`, 10_000);
  return {
    get,
    records,
    finished,
    uiPort: String(uiPort),
    child,
    log: () => log,
  };
}

const find = (records: RequestDetail[], url: string) => {
  const record = records.find((candidate) => candidate.url === url);
  assert.ok(record, `no record for ${url}`);
  return record;
};

test("the shop: N+1, transaction, outbound call and diff through the command line", async (t) => {
  const { get, records, finished, uiPort, log } = await startShop(t, [
    "--serial",
  ]);
  // All at once, on purpose: serial mode has to keep them apart.
  await Promise.all([
    get("/orders"),
    get("/orders?join"),
    get("/customers"),
    get("/checkout", { method: "POST" }),
    get("/traced?id=4"),
  ]);
  await finished(5);

  const slow = find(records(), "/orders");
  const [repeated] = slow.groups.filter((group) => group.repeated);
  assert.equal(repeated?.shape, "SELECT name FROM customers WHERE id = ?");
  assert.deepEqual([repeated?.count, repeated?.distinct], [12, 12]);
  assert.equal(slow.summary.probable, 0);

  const fast = find(records(), "/orders?join");
  assert.equal(fast.summary.counts.postgres, 1);
  assert.equal(find(records(), "/customers").summary.counts.postgres, 1);
  const checkout = find(records(), "/checkout");
  assert.deepEqual(
    checkout.events
      .filter(({ source }) => source === "postgres")
      .map(({ shape }) => shape.split(" ")[0]),
    ["BEGIN", "UPDATE", "SELECT", "COMMIT"],
  );
  const traced = find(records(), "/traced?id=4").events[0];
  assert.deepEqual([traced?.via, traced?.params], ["trace", ["4"]]);
  for (const record of records())
    assert.equal(record.summary.failed, 0, JSON.stringify(record.events));

  // Whichever of the two order pages ran first had to fetch the rate.
  const outbound = records().flatMap((record) =>
    record.events.filter(({ source }) => source === "http"),
  );
  if (!process.env.TEST_REDIS_URL) assert.equal(outbound.length, 1);
  assert.ok(outbound.every((event) => event.result === "200"));

  const list = await cli(["list", "--ui-port", uiPort]);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /GET \/orders .*N\+1: 12 repeated calls/);
  const show = await cli(["show", String(slow.id), "--ui-port", uiPort]);
  assert.match(show.stdout, /12x SELECT name FROM customers/);
  assert.match(show.stdout, /exact/);

  const diff = await cli([
    "diff",
    String(slow.id),
    String(fast.id),
    "--ui-port",
    uiPort,
    "--json",
  ]);
  assert.equal(diff.code, 1);
  const { rows, sameRequest } = JSON.parse(diff.stdout) as RequestDiff;
  assert.equal(sameRequest, true);
  const gone = rows.find(
    (row) => row.shape === "SELECT name FROM customers WHERE id = ?",
  );
  assert.deepEqual(
    [gone?.status, gone?.countA, gone?.countB],
    ["removed", 12, 0],
  );
  assert.equal(
    (await cli(["diff", `${slow.id}`, `${slow.id}`, "--ui-port", uiPort])).code,
    0,
  );
  assert.equal((await cli(["show", "999", "--ui-port", uiPort])).code, 2);
  assert.doesNotMatch(log(), /no longer recorded/);
});

test("the shop: trace comments stay exact without serial mode", async (t) => {
  const { get, records, finished } = await startShop(t);
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => get(`/traced?id=${i + 1}`)),
  );
  await finished(12);
  for (const record of records()) {
    const id = new URL(record.url, "http://shop").searchParams.get("id");
    // The Redis client may still be setting up its connection, which carries no trace id.
    const queries = record.events.filter(
      (event) => event.source === "postgres",
    );
    assert.deepEqual(
      queries.map((event) => [event.via, event.params]),
      [["trace", [id]]],
    );
  }
});

test("the shop: a fault rule reaches the app as a database error", async (t) => {
  const { records, finished, uiPort, child } = await startShop(t, [
    "--fail",
    "UPDATE orders",
    "--delay",
    "150:JOIN customers",
  ]);
  const port = child.spawnargs[child.spawnargs.indexOf("--port") + 1];
  const failed = await fetch(`http://localhost:${port}/checkout`, {
    method: "POST",
  });
  assert.equal(failed.status, 500);
  assert.match(
    await failed.text(),
    /failed on purpose by a queryfall fault rule/,
  );
  await (await fetch(`http://localhost:${port}/orders?join`)).text();
  await finished(2);
  const checkout = find(records(), "/checkout");
  assert.equal(
    checkout.events
      .find((event) => event.fault)
      ?.text.startsWith("UPDATE orders"),
    true,
  );
  assert.equal(
    checkout.events.some((event) => event.text === "ROLLBACK" && !event.error),
    true,
  );
  const slow = find(records(), "/orders?join").events.find(
    (event) => event.fault,
  );
  assert.ok((slow?.duration ?? 0) >= 140);
  assert.equal((await cli(["list", "--ui-port", uiPort])).code, 0);
});

const ports = async () => [
  "--port",
  `${nextPort()}`,
  "--ui-port",
  `${nextPort()}`,
];

test("the exit code of the command is passed on, with its environment set", async () => {
  const script =
    "const u = new URL(process.env.DATABASE_URL); console.log(u.hostname, u.port !== '5432', u.pathname, process.env.PORT > 0, !!process.env.HTTP_PROXY); process.exitCode = 7";
  const env = {
    ...clean(),
    DATABASE_URL: "postgres://me:pw@db.example:5432/shop",
  };
  const result = await cli(
    ["run", ...(await ports()), "--", process.execPath, "-e", script],
    env,
  );
  assert.equal(result.code, 7);
  assert.equal(result.stdout.trim(), "127.0.0.1 true /shop true true");
  assert.match(result.stderr, /postgres +db\.example:5432/);
  assert.match(result.stderr, /redis +not captured: REDIS_URL is not set/);
  assert.doesNotMatch(result.stderr, /me:pw/);
});

test("urls are found in .env, and an existing proxy is respected", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "queryfall-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(
    path.join(folder, ".env"),
    "DATABASE_URL=postgres://u@db.example/app\nREDIS_URL=rediss://cache\n",
  );
  const script =
    "console.log(process.env.DATABASE_URL, process.env.REDIS_URL, process.env.HTTP_PROXY)";
  const env = { ...clean(), HTTP_PROXY: "http://corp:1" };
  const result = await cli(
    ["run", ...(await ports()), "--", process.execPath, "-e", script],
    env,
    folder,
  );
  assert.equal(result.code, 0);
  assert.match(
    result.stdout,
    /^postgres:\/\/u@127\.0\.0\.1:\d+\/app undefined http:\/\/corp:1/,
  );
  assert.match(
    result.stderr,
    /redis +not captured: REDIS_URL: the URL asks for TLS/,
  );
  assert.match(
    result.stderr,
    /outbound +not captured: HTTP_PROXY is already set/,
  );
});

test("Node's fetch in the app goes through the outbound proxy", async (t) => {
  const api = await serve(
    t,
    createServer((_req, res) => res.end("pong")),
  );
  const script = `fetch("http://127.0.0.1:${api}/ping").then((r) => r.text()).then(console.log)`;
  const result = await cli([
    "run",
    ...(await ports()),
    "--",
    process.execPath,
    "-e",
    script,
  ]);
  assert.equal(result.stdout.trim(), "pong");
  assert.equal(result.code, 0);
});

test("problems at start-up give exit code 2 and a reason", async (t) => {
  const missing = await cli([
    "run",
    ...(await ports()),
    "--",
    "no-such-command-here",
  ]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /could not start "no-such-command-here"/);

  const busy = await serve(t, createServer());
  const taken = await cli([
    "run",
    "--port",
    `${busy}`,
    "--",
    process.execPath,
    "-e",
    "0",
  ]);
  assert.equal(taken.code, 2);
  assert.match(
    taken.stderr,
    /port \d+ is not available; choose another one with --port/,
  );

  const nobody = await cli(["list", "--ui-port", `${nextPort()}`]);
  assert.equal(nobody.code, 2);
  assert.match(nobody.stderr, /no queryfall session/);
  assert.equal((await cli(["run"])).code, 2);
});

test("help and version", async () => {
  assert.match(
    (await cli(["--help"])).stdout,
    /queryfall run \[flags\] -- <command>/,
  );
  assert.match((await cli(["--version"])).stdout, /^\d+\.\d+\.\d+\n$/);
});

test("arguments survive a Windows batch file", {
  skip: process.platform !== "win32",
}, async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "query fall-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(
    path.join(folder, "show.js"),
    "console.log(JSON.stringify(process.argv.slice(2)))",
  );
  writeFileSync(
    path.join(folder, "show.cmd"),
    `@"${process.execPath}" "%~dp0show.js" %*\r\n`,
  );
  const args = [
    "two words",
    'say "hi"',
    "a&b|c>d",
    "100%PATH%",
    "x^y!z",
    "back\\slash\\",
    "",
  ];
  const env = clean();
  const name =
    Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[name] = `${folder};${env[name]}`;
  const result = await cli(
    ["run", ...(await ports()), "--", "show", ...args],
    env,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});
