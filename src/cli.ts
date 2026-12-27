#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { HELP, parseCommand, UsageError } from "./args.ts";
import {
  clean,
  formatDiff,
  formatRequest,
  painter,
  requestLine,
  useColor,
} from "./format.ts";
import { run } from "./run.ts";
import type { RequestDetail, RequestDiff, SessionState } from "./types.ts";

const paint = painter(useColor(process.stdout, process.env));
/** Terminal width. A pipe has none, so the usual variable can set it. */
const width = process.stdout.columns ?? (Number(process.env.COLUMNS) || 120);
const print = (text: string) => process.stdout.write(`${text}\n`);
const log = (text: string) => process.stderr.write(`${text}\n`);

function version(): string {
  const file = new URL("../package.json", import.meta.url);
  return (JSON.parse(readFileSync(file, "utf8")) as { version: string })
    .version;
}

/** Reads from the inspector of a running session. */
async function ask<T>(uiPort: number, path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${uiPort}/api/${path}`);
  } catch {
    throw new Error(
      `no queryfall session on port ${uiPort}; start one with "queryfall run", or pass --ui-port`,
    );
  }
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}

async function main(argv: string[]): Promise<number> {
  const command = parseCommand(argv);
  switch (command.name) {
    case "help":
      print(HELP);
      return 0;
    case "version":
      print(version());
      return 0;
    case "run":
      return run(command.options, {
        version: version(),
        env: process.env,
        log,
        print,
        paint: painter(useColor(process.stderr, process.env)),
      });
    case "list": {
      const { requests, unattributed } = await ask<SessionState>(
        command.uiPort,
        "state",
      );
      if (command.json) print(JSON.stringify(requests));
      else {
        for (const request of requests) print(requestLine(request, paint));
        if (requests.length === 0) print("No requests yet.");
        if (unattributed > 0)
          print(paint("dim", `${unattributed} calls matched no request`));
      }
      return 0;
    }
    case "show": {
      const detail = await ask<RequestDetail>(
        command.uiPort,
        `requests/${command.id}`,
      );
      print(
        command.json
          ? JSON.stringify(detail)
          : formatRequest(detail, paint, width),
      );
      return 0;
    }
    case "diff": {
      const diff = await ask<RequestDiff>(
        command.uiPort,
        `diff?a=${command.a}&b=${command.b}`,
      );
      print(
        command.json ? JSON.stringify(diff) : formatDiff(diff, paint, width),
      );
      return diff.sameCalls ? 0 : 1;
    }
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  log(`queryfall: ${clean((error as Error).message)}`);
  if (error instanceof UsageError) log('Run "queryfall --help" for usage.');
  process.exitCode = 2;
}
