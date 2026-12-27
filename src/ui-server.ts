import { readFile } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { fileURLToPath } from "node:url";
import { describe, diffRequests, summarize } from "./analyze.ts";
import type { FaultRules } from "./faults.ts";
import type { SerialGate } from "./gate.ts";
import type { Recorder } from "./recorder.ts";
import type { SessionState, TargetInfo } from "./types.ts";

export interface UiOptions {
  version: string;
  recorder: Recorder;
  faults: FaultRules;
  gate: SerialGate;
  appUrl: string;
  targets: TargetInfo[];
  threshold: number;
}

const MAX_BODY = 64 * 1024;
const UPDATE_INTERVAL_MS = 120;

/** Works from src/ and from dist/, which are both one level below the package folder. */
const PACKAGE = new URL("../", import.meta.url);
const FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "ui/index.html", type: "text/html; charset=utf-8" },
  "/styles.css": { file: "ui/styles.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "ui/favicon.svg", type: "image/svg+xml" },
  "/app.js": { file: "dist/ui/app.js", type: "text/javascript; charset=utf-8" },
};

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A page on another site can point its own domain at 127.0.0.1; its Host header gives it away. */
function isLocalHost(host: string | undefined): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? "");
}

async function readJson(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "send application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
  if (typeof value !== "object" || value === null)
    throw new HttpError(400, "send a JSON object");
  return value as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(value));
}

/** The inspector: static files, a small JSON API and a stream of change notices. */
export class UiServer {
  readonly #options: UiOptions;
  #listeners = new Set<ServerResponse>();
  #timer: NodeJS.Timeout | null = null;

  constructor(options: UiOptions) {
    this.#options = options;
    options.recorder.on("change", () => this.#announce());
  }

  createServer(): Server {
    return http.createServer((req, res) => {
      this.#handle(req, res).catch((error: Error) => {
        const status = error instanceof HttpError ? error.status : 500;
        sendJson(res, status, { error: error.message });
      });
    });
  }

  #announce(): void {
    if (this.#timer || this.#listeners.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      for (const listener of this.#listeners)
        listener.write("data: change\n\n");
    }, UPDATE_INTERVAL_MS);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { host, origin } = req.headers;
    if (!isLocalHost(host))
      throw new HttpError(403, "open the inspector on localhost");
    if (origin !== undefined && origin !== `http://${host}`) {
      throw new HttpError(403, "cross-origin requests are not allowed");
    }
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname.startsWith("/api/")) {
      await this.#api(req, res, url);
      return;
    }
    const entry = req.method === "GET" ? FILES[url.pathname] : undefined;
    if (!entry) throw new HttpError(404, "not found");
    const content = await readFile(fileURLToPath(new URL(entry.file, PACKAGE)));
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": entry.type });
    res.end(content);
  }

  async #api(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const { recorder, faults, gate, threshold } = this.#options;
    const [, , resource = "", id] = url.pathname.split("/");
    switch (`${req.method} ${resource}`) {
      case "GET state":
        return sendJson(res, 200, this.#state());
      case "GET requests":
        return sendJson(res, 200, describe(this.#find(id), threshold));
      case "GET diff": {
        const a = this.#find(url.searchParams.get("a"));
        const b = this.#find(url.searchParams.get("b"));
        return sendJson(res, 200, diffRequests(a, b, threshold));
      }
      case "GET unattributed":
        return sendJson(res, 200, recorder.unattributed());
      case "GET stream":
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/event-stream",
        });
        res.write("data: change\n\n");
        this.#listeners.add(res);
        res.on("close", () => this.#listeners.delete(res));
        return;
      case "POST serial": {
        const { enabled } = await readJson(req);
        if (typeof enabled !== "boolean")
          throw new HttpError(400, "enabled must be true or false");
        gate.enabled = enabled;
        break;
      }
      case "POST faults": {
        const { action, ms, match } = await readJson(req);
        try {
          faults.add({
            action: String(action),
            match: typeof match === "string" ? match : "",
            ...(typeof ms === "number" ? { ms } : {}),
          });
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
        break;
      }
      case "DELETE faults":
        if (!faults.remove(Number(id)))
          throw new HttpError(404, "no such rule");
        break;
      case "POST clear":
        await readJson(req);
        recorder.clear();
        break;
      default:
        throw new HttpError(404, "not found");
    }
    this.#announce();
    sendJson(res, 200, this.#state());
  }

  #find(id: string | null | undefined) {
    const record = this.#options.recorder.request(Number(id));
    if (!record) throw new HttpError(404, `no request with id ${id}`);
    return record;
  }

  #state(): SessionState {
    const { version, recorder, faults, gate, appUrl, targets, threshold } =
      this.#options;
    return {
      version,
      serial: gate.enabled,
      appUrl,
      targets,
      faults: faults.list(),
      requests: recorder
        .requests()
        .map((record) => summarize(record, threshold)),
      unattributed: recorder.unattributed().length,
    };
  }
}
