import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createShopDatabase } from "../../examples/shop/database.ts";
import type { RequestDetail } from "../../src/types.ts";
import { createFakeRedis } from "../fakes/redis.ts";
import { serve, until } from "./tools.ts";

const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const CLI = file("../../src/cli.ts");
const NODE_SHOP = [process.execPath, file("../../examples/shop/app.js")];

export const clean = () => {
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
 * Ports for the CLI to listen on. "Any free port" would come from the range that outgoing
 * connections use, so another test could take it before the CLI does. Test files run at the same
 * time, so each needs a range of its own.
 */
export function portsFrom(first: number): () => number {
  let next = first;
  return () => next++;
}

/** Runs the CLI to its end without blocking the servers in this process. */
export async function cli(args: string[], env = clean(), cwd = process.cwd()) {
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
export async function startShop(
  t: TestContext,
  nextPort: () => number,
  flags: string[] = [],
  app = NODE_SHOP,
) {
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
      ...app,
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
    port,
    uiPort: String(uiPort),
    child,
    log: () => log,
  };
}

export const find = (records: RequestDetail[], url: string) => {
  const record = records.find((candidate) => candidate.url === url);
  assert.ok(record, `no record for ${url}`);
  return record;
};
