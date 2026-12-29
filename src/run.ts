import { describe, summarize } from "./analyze.ts";
import type { RunOptions } from "./args.ts";
import { startChild } from "./child.ts";
import { type Paint, requestLine } from "./format.ts";
import { SerialGate } from "./gate.ts";
import { HttpProxy } from "./http-proxy.ts";
import { choosePort, isFree, listen, listenLoopback, track } from "./net.ts";
import { createOutboundProxy } from "./outbound.ts";
import { createPgProxy } from "./pg/proxy.ts";
import { Recorder } from "./recorder.ts";
import { createRedisProxy } from "./redis/proxy.ts";
import {
  findVariable,
  parsePostgresUrl,
  parseRedisUrl,
  type Target,
} from "./targets.ts";
import type { TargetInfo } from "./types.ts";
import { UiServer } from "./ui-server.ts";

export interface RunContext {
  version: string;
  env: NodeJS.ProcessEnv;
  /** Messages for the person at the terminal. */
  log: (line: string) => void;
  /** Data for `--json`. */
  print: (line: string) => void;
  paint: Paint;
}

const PROXY_VARIABLES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
];

function portError(error: unknown, port: number, flag: string): Error {
  const { code } = error as NodeJS.ErrnoException;
  if (code !== "EADDRINUSE" && code !== "EACCES") return error as Error;
  return new Error(
    `port ${port} is not available; choose another one with ${flag}`,
  );
}

/** Starts the proxies and the app, and resolves with the exit code of the app. */
export async function run(
  options: RunOptions,
  context: RunContext,
): Promise<number> {
  const { env, log, paint } = context;
  const recorder = new Recorder(options.keep);
  const gate = new SerialGate(options.serial);
  const { faults } = options;
  const closers: (() => Promise<void>)[] = [];
  const childEnv: NodeJS.ProcessEnv = { ...env };
  const targets: TargetInfo[] = [];
  const warn = (message: string) =>
    log(paint("yellow", `queryfall: ${message}`));

  const addDatabase = async (
    name: string,
    variable: string,
    parse: (url: string) => Target,
    create: (
      address: Extract<Target, { ok: true }>["address"],
    ) => ReturnType<typeof createPgProxy>,
  ) => {
    const found = findVariable(variable, env, options.envFile);
    if (!found) {
      targets.push({ name, active: false, detail: `${variable} is not set` });
      return;
    }
    const target = parse(found.value);
    if (!target.ok) {
      targets.push({
        name,
        active: false,
        detail: `${variable}: ${target.reason}`,
      });
      return;
    }
    const server = create(target.address);
    closers.push(track(server));
    const port = await listen(server, 0);
    childEnv[variable] = target.rewrite(port);
    const { host, port: remote } = target.address;
    targets.push({
      name,
      active: true,
      detail: `${host}:${remote} (${variable} from ${found.from})`,
    });
  };

  try {
    const shared = { recorder, faults, keepValues: options.params, warn };
    await addDatabase(
      "postgres",
      options.databaseEnv,
      parsePostgresUrl,
      (target) => createPgProxy({ ...shared, target }),
    );
    await addDatabase("redis", options.redisEnv, parseRedisUrl, (target) =>
      createRedisProxy({ ...shared, target }),
    );

    const existing = PROXY_VARIABLES.find((variable) => env[variable]);
    if (!options.outbound || existing) {
      const detail = existing
        ? `${existing} is already set`
        : "turned off with --no-outbound";
      targets.push({ name: "outbound", active: false, detail });
    } else {
      const server = createOutboundProxy({
        recorder,
        keepValues: options.params,
      });
      closers.push(track(server));
      const url = `http://127.0.0.1:${await listen(server, 0)}`;
      for (const variable of PROXY_VARIABLES.slice(0, 4))
        childEnv[variable] = url;
      // Node's own fetch looks at the proxy variables only when asked to.
      childEnv.NODE_USE_ENV_PROXY = "1";
      targets.push({
        name: "outbound",
        active: true,
        detail: "HTTP_PROXY and HTTPS_PROXY",
      });
    }

    const appPort =
      options.appPort ?? (await choosePort([options.port, options.uiPort]));
    childEnv.PORT = String(appPort);
    const proxy = new HttpProxy({ appPort, recorder, gate });
    const front = await listenLoopback(
      () => proxy.createServer(),
      options.port,
    ).catch((error) => {
      throw portError(error, options.port, "--port");
    });
    closers.push(front.close);
    const appUrl = `http://localhost:${options.port}`;
    const ui = new UiServer({
      version: context.version,
      recorder,
      faults,
      gate,
      appUrl,
      targets,
      threshold: options.threshold,
    });
    const uiServer = await listenLoopback(
      () => ui.createServer(),
      options.uiPort,
    ).catch((error) => {
      throw portError(error, options.uiPort, "--ui-port");
    });
    closers.push(uiServer.close);

    log(paint("bold", `queryfall ${context.version}`));
    log(
      `  open       ${paint("cyan", appUrl)}  (your app gets PORT=${appPort})`,
    );
    log(`  inspector  ${paint("cyan", `http://localhost:${options.uiPort}`)}`);
    for (const { name, active, detail } of targets) {
      log(
        `  ${name.padEnd(10)} ${active ? detail : paint("yellow", `not captured: ${detail}`)}`,
      );
    }
    log(
      `  matching   ${options.serial ? "serial, exact" : "by time, probable (exact with --serial or trace ids)"}`,
    );

    recorder.on("settled", (record) => {
      if (options.json)
        context.print(JSON.stringify(describe(record, options.threshold)));
      else if (!options.quiet)
        log(requestLine(summarize(record, options.threshold), paint));
    });

    const child = startChild(
      options.command,
      options.args,
      childEnv,
      options.json,
    );
    // Ctrl+C reaches the child directly from the terminal; queryfall only waits for it to finish.
    const onInterrupt = () => {};
    const onTerminate = () => child.stop("SIGTERM");
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    process.on("SIGHUP", onTerminate);
    try {
      const code = await child.exit.catch((error: Error) => {
        throw new Error(
          `could not start "${options.command}": ${error.message}`,
        );
      });
      if (code !== 0 && !proxy.appSeen && !(await isFree(appPort))) {
        warn(
          `the command failed and another program uses port ${appPort}, which was meant for the app. ${options.appPort ? "Stop that program or choose another --app-port." : "Run it again to get another port."}`,
        );
      }
      return code;
    } finally {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
      process.off("SIGHUP", onTerminate);
    }
  } finally {
    await Promise.all(closers.map((close) => close()));
  }
}
