import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";
import { forwardHeaders } from "./http-proxy.ts";
import type { Recorder } from "./recorder.ts";
import { urlShape } from "./shape.ts";
import type { CaptureEvent } from "./types.ts";

/** Client data after this much silence starts a new call on a reused HTTPS tunnel. */
const TUNNEL_GAP_MS = 100;

export interface OutboundOptions {
  recorder: Recorder;
  keepValues: boolean;
}

/** Forward proxy for the calls the app makes. HTTPS stays encrypted: only the host is visible. */
export function createOutboundProxy(options: OutboundOptions): Server {
  const server = http.createServer((req, res) => {
    if (URL.canParse(req.url ?? ""))
      forward(new URL(req.url as string), req, res, options);
    else res.writeHead(400).end("queryfall: this port is an HTTP proxy\n");
  });
  // Plain HTTP that arrives inside a CONNECT tunnel, as some clients send it.
  const tunnelled = new WeakMap<Socket, string>();
  const inner = http.createServer((req, res) => {
    forward(
      new URL(req.url ?? "/", `http://${tunnelled.get(req.socket)}`),
      req,
      res,
      options,
    );
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = req.url ?? "";
    const parsed = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(target);
    if (!parsed) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const upstream = connect(
      Number(parsed[2]),
      (parsed[1] as string).replace(/^\[|\]$/g, ""),
    );
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    const refused = (error: Error) => {
      const event = options.recorder.beginEvent({
        source: "http",
        text: `CONNECT ${target}`,
        shape: `CONNECT ${target}`,
      });
      options.recorder.endEvent(event, { error: error.message });
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    };
    upstream.once("error", refused);
    upstream.once("connect", () => {
      upstream.off("error", refused);
      upstream.on("error", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) client.unshift(head);
      upstream.on("close", () => client.end());
      client.once("readable", () => {
        const first: Buffer | null = client.read();
        if (first === null) return;
        client.unshift(first);
        if (/^[A-Z]+ \S+ HTTP\/1/.test(first.toString("latin1"))) {
          upstream.removeAllListeners("close");
          upstream.destroy();
          tunnelled.set(client, target);
          inner.emit("connection", client);
          client.resume();
        } else {
          tunnel(target, client, upstream, options);
        }
      });
      // A protocol where the server speaks first.
      upstream.pipe(client);
    });
  });
  return server;
}

function forward(
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  { recorder, keepValues }: OutboundOptions,
): void {
  const method = req.method ?? "GET";
  const shape = urlShape(method, url.href);
  const headers = forwardHeaders(req);
  const event = recorder.beginEvent({
    source: "http",
    text: keepValues ? `${method} ${url.href}` : shape,
    shape,
    hints: Object.values(headers).flat(),
  });
  let bytes = 0;
  const fail = (error: Error) => {
    recorder.endEvent(event, { bytes, error: error.message });
    if (res.headersSent) res.destroy();
    else
      res
        .writeHead(502, { "content-type": "text/plain" })
        .end(`queryfall: ${error.message}\n`);
  };
  const upstream = http.request(url, { method, headers, agent: false });
  upstream.on("error", fail);
  upstream.on("response", (reply) => {
    res.writeHead(
      reply.statusCode ?? 502,
      reply.statusMessage,
      forwardHeaders(reply),
    );
    reply.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    reply.on("error", fail);
    reply.on("end", () =>
      recorder.endEvent(event, { bytes, result: String(reply.statusCode) }),
    );
    reply.pipe(res);
  });
  res.on("close", () => {
    if (!res.writableFinished)
      upstream.destroy(new Error("the app closed the connection"));
  });
  req.pipe(upstream);
}

/**
 * One tunnel can carry many calls. Without decrypting it, a new call is assumed when the client
 * sends data after a pause, or after the request that made the previous call has finished.
 */
function tunnel(
  target: string,
  client: Socket,
  upstream: Socket,
  { recorder }: OutboundOptions,
): void {
  const text = `HTTPS ${target.replace(/:443$/, "")}`;
  let event: CaptureEvent | null = null;
  let bytes = 0;
  let lastByte = 0;
  let answered = false;

  const finish = (error?: string) => {
    if (!event) return;
    const result = answered
      ? { bytes }
      : { bytes, error: error ?? "closed without an answer" };
    recorder.endEvent(event, result, lastByte);
    event = null;
  };
  const ownerActive = () =>
    typeof event?.requestId === "number" && recorder.isActive(event.requestId);
  /** A slow stream may pause; the call is over only when the request that made it is over too. */
  const onIdle = () => {
    if (ownerActive()) idle = setTimeout(onIdle, TUNNEL_GAP_MS);
    else finish();
  };
  let idle: NodeJS.Timeout | undefined;
  client.on("data", () => {
    const now = recorder.now();
    const ownerDone = typeof event?.requestId === "number" && !ownerActive();
    if (answered && (now - lastByte >= TUNNEL_GAP_MS || ownerDone)) finish();
    clearTimeout(idle);
    if (!event) {
      event = recorder.beginEvent({ source: "http", text, shape: text });
      bytes = 0;
      answered = false;
    }
    lastByte = now;
  });
  upstream.on("data", (chunk: Buffer) => {
    if (!event) return;
    bytes += chunk.length;
    lastByte = recorder.now();
    answered = true;
    clearTimeout(idle);
    idle = setTimeout(onIdle, TUNNEL_GAP_MS);
  });
  upstream.on("close", () => {
    clearTimeout(idle);
    finish();
  });
  client.pipe(upstream);
}
