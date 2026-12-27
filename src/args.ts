import { parseArgs } from "node:util";
import { FaultRules } from "./faults.ts";

export class UsageError extends Error {}

export const DEFAULT_PORT = 18300;
export const DEFAULT_UI_PORT = 18301;

export interface RunOptions {
  command: string;
  args: string[];
  port: number;
  uiPort: number;
  /** Null means: pick a free port. */
  appPort: number | null;
  serial: boolean;
  faults: FaultRules;
  threshold: number;
  keep: number;
  envFile: string;
  databaseEnv: string;
  redisEnv: string;
  outbound: boolean;
  params: boolean;
  json: boolean;
  quiet: boolean;
}

export type Command =
  | { name: "help" }
  | { name: "version" }
  | { name: "run"; options: RunOptions }
  | { name: "list"; uiPort: number; json: boolean }
  | { name: "show"; uiPort: number; json: boolean; id: number }
  | { name: "diff"; uiPort: number; json: boolean; a: number; b: number };

export const HELP = `queryfall: see which queries, Redis commands and outbound calls each request caused

Usage:
  queryfall run [flags] -- <command> [args]   start your app behind the proxies
  queryfall list [--json]                     requests of the running session
  queryfall show <id> [--json]                waterfall of one request
  queryfall diff <a> <b> [--json]             compare two requests

Flags for run:
  --port <n>            port to open in the browser (default ${DEFAULT_PORT})
  --ui-port <n>         inspector port (default ${DEFAULT_UI_PORT}; list, show and diff accept it too)
  --app-port <n>        port your app listens on, if it ignores PORT (default: a free port)
  --serial              run one request at a time, so that matching is exact
  --delay <ms>:<match>  add latency to matching queries; repeatable
  --fail <match>        fail matching queries; repeatable
  --n1 <n>              repeats that count as an N+1 (default 5)
  --keep <n>            requests to keep in memory (default 500)
  --env-file <file>     where to look for URLs missing from the environment (default .env)
  --database-env <NAME> variable with the Postgres URL (default DATABASE_URL)
  --redis-env <NAME>    variable with the Redis URL (default REDIS_URL)
  --no-outbound         do not set HTTP_PROXY and HTTPS_PROXY
  --no-params           do not keep bind values and literals
  --json                print one JSON object per finished request on stdout
  --quiet               do not print a line per request

  <match> is text (any case) or /regular expression/flags

  -h, --help            show this help
  -v, --version         show the version

For local development only.`;

function integer(
  flag: string,
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new UsageError(
      `${flag} must be a whole number from ${min} to ${max}`,
    );
  }
  return number;
}

const port = (flag: string, value: string | undefined, fallback: number) =>
  integer(flag, value, fallback, 1, 65535);

/** Runs `parseArgs` and reports its complaints as usage errors. */
function checked<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function parseRun(argv: string[]): Command {
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const { values, positionals } = checked(() =>
    parseArgs({
      args: own,
      strict: true,
      allowPositionals: true,
      options: {
        port: { type: "string" },
        "ui-port": { type: "string" },
        "app-port": { type: "string" },
        serial: { type: "boolean" },
        delay: { type: "string", multiple: true },
        fail: { type: "string", multiple: true },
        n1: { type: "string" },
        keep: { type: "string" },
        "env-file": { type: "string" },
        "database-env": { type: "string" },
        "redis-env": { type: "string" },
        "no-outbound": { type: "boolean" },
        "no-params": { type: "boolean" },
        json: { type: "boolean" },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }),
  );
  if (values.help) return { name: "help" };
  if (positionals.length > 0) {
    throw new UsageError(
      `put "--" before your command: queryfall run -- ${positionals.join(" ")}`,
    );
  }
  const [command, ...args] = split < 0 ? [] : argv.slice(split + 1);
  if (!command)
    throw new UsageError("no command given: queryfall run -- <command>");

  const faults = new FaultRules();
  const addFault = (flag: string, rule: Parameters<FaultRules["add"]>[0]) => {
    try {
      faults.add(rule);
    } catch (error) {
      throw new UsageError(`${flag}: ${(error as Error).message}`);
    }
  };
  for (const value of values.delay ?? []) {
    const rule = /^(\d+):(.+)$/s.exec(value);
    if (!rule)
      throw new UsageError(
        "--delay needs <ms>:<match>, for example 500:orders",
      );
    addFault("--delay", {
      action: "delay",
      ms: Number(rule[1]),
      match: rule[2] as string,
    });
  }
  for (const match of values.fail ?? [])
    addFault("--fail", { action: "fail", match });

  const appPort = values["app-port"];
  const options: RunOptions = {
    command,
    args,
    port: port("--port", values.port, DEFAULT_PORT),
    uiPort: port("--ui-port", values["ui-port"], DEFAULT_UI_PORT),
    appPort: appPort === undefined ? null : port("--app-port", appPort, 0),
    serial: values.serial ?? false,
    faults,
    threshold: integer("--n1", values.n1, 5, 2, 1_000_000),
    keep: integer("--keep", values.keep, 500, 2, 100_000),
    envFile: values["env-file"] ?? ".env",
    databaseEnv: values["database-env"] ?? "DATABASE_URL",
    redisEnv: values["redis-env"] ?? "REDIS_URL",
    outbound: !values["no-outbound"],
    params: !values["no-params"],
    json: values.json ?? false,
    quiet: values.quiet ?? false,
  };
  const ports = [options.port, options.uiPort, options.appPort].filter(
    (value) => value !== null,
  );
  if (new Set(ports).size < ports.length) {
    throw new UsageError("--port, --ui-port and --app-port must be different");
  }
  return { name: "run", options };
}

export function parseCommand(argv: string[]): Command {
  const [name, ...rest] = argv;
  if (
    name === undefined ||
    name === "-h" ||
    name === "--help" ||
    name === "help"
  )
    return { name: "help" };
  if (name === "-v" || name === "--version") return { name: "version" };
  if (name === "run") return parseRun(rest);
  if (name !== "list" && name !== "show" && name !== "diff") {
    throw new UsageError(`unknown command "${name}"`);
  }
  const { values, positionals } = checked(() =>
    parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        "ui-port": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }),
  );
  if (values.help) return { name: "help" };
  const expected = { list: 0, show: 1, diff: 2 }[name];
  if (positionals.length !== expected) {
    const usage = { list: "list", show: "show <id>", diff: "diff <a> <b>" }[
      name
    ];
    throw new UsageError(`usage: queryfall ${usage}`);
  }
  const [a = 0, b = 0] = positionals.map((value) =>
    integer(
      "the request id",
      value.replace(/^#/, ""),
      0,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
  );
  const shared = {
    uiPort: port("--ui-port", values["ui-port"], DEFAULT_UI_PORT),
    json: values.json ?? false,
  };
  if (name === "list") return { name, ...shared };
  if (name === "show") return { name, ...shared, id: a };
  return { name, ...shared, a, b };
}
