import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";

const SHELL_META = /([()\][%!^"`<>&|;, *?])/g;

/** Finds the file Windows would run, so that .cmd shims such as npm work without a shell. */
export function resolveWindows(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): string | null {
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  const names = path.extname(command)
    ? [command, ...extensions.map((e) => command + e)]
    : extensions.map((e) => command + e);
  const searchPath =
    Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ??
    "";
  const folders = /[\\/]/.test(command)
    ? [cwd]
    : [cwd, ...searchPath.split(";").filter(Boolean)];
  for (const folder of folders) {
    for (const name of names) {
      const file = path.resolve(folder, name);
      if (existsSync(file) && statSync(file).isFile()) return file;
    }
  }
  return null;
}

/** Quotes one argument for a batch file run by cmd.exe. The shim parses it a second time. */
export function quoteForCmd(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(SHELL_META, "^$1").replace(SHELL_META, "^$1");
}

export interface RunningChild {
  process: ChildProcess;
  /** Exit code, or 128 + signal number. Rejects if the command could not be started. */
  exit: Promise<number>;
  stop: (signal: NodeJS.Signals) => void;
}

export function startChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdoutToStderr: boolean,
): RunningChild {
  const stdio = ["inherit", stdoutToStderr ? 2 : "inherit", "inherit"] as const;
  const windows = process.platform === "win32";
  const file = windows ? resolveWindows(command, env, process.cwd()) : command;
  const batch = file !== null && windows && /\.(?:cmd|bat)$/i.test(file);
  const child = batch
    ? spawn(
        env.ComSpec ?? "cmd.exe",
        [
          "/d",
          "/s",
          "/c",
          `"${[file.replace(SHELL_META, "^$1"), ...args.map(quoteForCmd)].join(" ")}"`,
        ],
        { env, stdio: [...stdio], windowsVerbatimArguments: true },
      )
    : spawn(file ?? command, args, { env, stdio: [...stdio] });

  const exit = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
    });
  });
  const stop = (signal: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // Windows has no signals; ending only cmd.exe would leave the real process running.
    if (windows && child.pid)
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    else child.kill(signal);
  };
  return { process: child, exit, stop };
}
