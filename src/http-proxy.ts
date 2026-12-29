import { randomBytes } from "node:crypto";
import http, {
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";
import type { SerialGate } from "./gate.ts";
import type { Recorder } from "./recorder.ts";
import type { RequestRecord } from "./types.ts";

export interface HttpProxyOptions {
  appPort: number;
  recorder: Recorder;
  gate: SerialGate;
  /** How long to wait for the app to open its port after it was started. */
  startTimeout?: number;
}

const HOP_BY_HOP = new Set([
  "connection",
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
]);

export type Headers = Record<string, string | string[]>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function forwardHeaders(
  message: IncomingMessage,
  keep: string[] = [],
): Headers {
  const named = (message.headers.connection ?? "")
    .toLowerCase()
    .split(/\s*,\s*/);
  const headers: Headers = {};
  for (const [name, values] of Object.entries(message.headersDistinct)) {
    const drop = HOP_BY_HOP.has(name) || named.includes(name);
    if (!values || (drop && !keep.includes(name))) continue;
    // Node wants a plain string for headers such as Host.
    headers[name] = values.length === 1 ? (values[0] as string) : values;
  }
  return headers;
}

function traceIdOf(headers: Headers): string | null {
  return (
    /^[\da-f]{2}-([\da-f]{32})-/i
      .exec(first(headers.traceparent) ?? "")?.[1]
      ?.toLowerCase() ?? null
  );
}

/** Gives the app a trace id to put into SQL comments, unless the caller already sent one. */
function addTrace(headers: Headers, record: RequestRecord): void {
  if (!traceIdOf(headers)) {
    headers.traceparent = `00-${record.traceId}-${record.traceId.slice(0, 16)}-01`;
  }
  headers["x-request-id"] ??= record.traceId;
}

/** Reverse proxy in front of the app. Every request through it becomes a record. */
export class HttpProxy {
  readonly #options: Required<HttpProxyOptions>;
  #appSeen = false;

  constructor(options: HttpProxyOptions) {
    this.#options = { startTimeout: 60_000, ...options };
  }

  /** True once a request has found the app listening. */
  get appSeen(): boolean {
    return this.#appSeen;
  }

  createServer(): Server {
    const server = http.createServer((req, res) => {
      this.#request(req, res).catch(() => res.destroy());
    });
    // Slow handlers and long uploads are normal while debugging.
    server.requestTimeout = 0;
    server.on(
      "upgrade",
      (req: IncomingMessage, socket: Socket, head: Buffer) => {
        this.#upgrade(req, socket, head).catch(() => socket.destroy());
      },
    );
    return server;
  }

  /** Waits for a turn (serial mode) and opens the record. */
  async #begin(req: IncomingMessage, headers: Headers, signal: AbortSignal) {
    const { gate, recorder } = this.#options;
    const traceId = traceIdOf(headers) ?? randomBytes(16).toString("hex");
    const arrived = recorder.now();
    await this.#waitForApp(signal);
    const pass = await gate.acquire(traceId, signal);
    const record = recorder.beginRequest({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      traceId,
      requestId: first(headers["x-request-id"]) ?? null,
      exclusive: pass.exclusive,
      queued: gate.enabled ? recorder.now() - arrived : 0,
    });
    addTrace(headers, record);
    return { record, release: pass.release };
  }

  #connect(req: IncomingMessage, headers: Headers): ClientRequest {
    return http.request({
      host: "localhost",
      port: this.#options.appPort,
      method: req.method,
      path: req.url,
      headers,
      agent: false,
    });
  }

  async #request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { recorder, appPort } = this.#options;
    const aborted = new AbortController();
    res.on("close", () => aborted.abort());
    const headers = forwardHeaders(req);
    const { record, release } = await this.#begin(req, headers, aborted.signal);

    let finished = false;
    const finish = (error?: string) => {
      if (finished) return;
      finished = true;
      void recorder.endRequest(record, error).then(release);
    };
    const fail = (error: Error) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(
          `queryfall: the app on port ${appPort} did not answer (${error.message})\n`,
        );
        recorder.firstByte(record, 502);
      } else {
        res.destroy();
      }
      finish(error.message);
    };
    if (res.destroyed) {
      finish("the client disconnected");
      return;
    }

    const upstream = this.#connect(req, headers);
    res.on("close", () => {
      if (!res.writableFinished) {
        finish("the client disconnected");
        upstream.destroy();
      }
    });
    upstream.on("error", (error) => {
      if (!finished) fail(error);
    });
    upstream.on("response", (reply) => {
      recorder.firstByte(record, reply.statusCode ?? 0);
      const replyHeaders = forwardHeaders(reply);
      replyHeaders["x-queryfall-request"] = String(record.id);
      res.writeHead(reply.statusCode ?? 502, reply.statusMessage, replyHeaders);
      // An event stream may stay open for hours; do not make other requests wait for it.
      if (/^text\/event-stream/i.test(reply.headers["content-type"] ?? "")) {
        res.flushHeaders();
        release();
      }
      reply.on("data", (chunk: Buffer) => {
        record.bytes += chunk.length;
      });
      reply.on("error", fail);
      reply.pipe(res);
      res.on("finish", () => finish());
    });
    if (req.headers["content-length"] ?? req.headers["transfer-encoding"])
      req.pipe(upstream);
    else upstream.end();
  }

  async #upgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): Promise<void> {
    const { recorder } = this.#options;
    const aborted = new AbortController();
    socket.on("close", () => aborted.abort());
    socket.on("error", () => socket.destroy());
    const headers = forwardHeaders(req, ["connection", "upgrade"]);
    const { record, release } = await this.#begin(req, headers, aborted.signal);
    const finish = (error?: string) => {
      void recorder.endRequest(record, error).then(release);
    };
    const upstream = this.#connect(req, headers);
    socket.on("close", () => upstream.destroy());
    const answer = (reply: IncomingMessage, replyHeaders: Headers) => {
      recorder.firstByte(record, reply.statusCode ?? 0);
      const lines = [`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}`];
      for (const [name, values] of Object.entries(replyHeaders)) {
        for (const value of [values].flat()) lines.push(`${name}: ${value}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
    };
    upstream.on("error", (error) => {
      finish(error.message);
      socket.destroy();
    });
    upstream.on("response", (reply) => {
      // The app refused the upgrade. Without a length the answer ends when the connection does.
      const { "transfer-encoding": _, ...replyHeaders } = forwardHeaders(reply);
      answer(reply, { ...replyHeaders, connection: "close" });
      reply.pipe(socket);
      reply.on("end", () => finish());
    });
    upstream.on("upgrade", (reply, appSocket, appHead) => {
      answer(reply, forwardHeaders(reply, ["connection", "upgrade"]));
      finish();
      if (appHead.length > 0) socket.write(appHead);
      if (head.length > 0) appSocket.write(head);
      socket.on("data", () => recorder.noteSocketActivity());
      appSocket.on("error", () => socket.destroy());
      appSocket.on("close", () => socket.destroy());
      socket.on("close", () => appSocket.destroy());
      socket.pipe(appSocket).pipe(socket);
    });
    upstream.end();
  }

  /** The first request often arrives before the app has finished starting. */
  async #waitForApp(signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.#options.startTimeout;
    while (!this.#appSeen && !signal.aborted && Date.now() < deadline) {
      this.#appSeen = await canConnect(this.#options.appPort);
      if (!this.#appSeen)
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "localhost" });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}
