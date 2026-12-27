import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { connect } from "node:net";
import { type TestContext, test } from "node:test";
import tls from "node:tls";
import { FaultRules } from "../src/faults.ts";
import { SerialGate } from "../src/gate.ts";
import { HttpProxy } from "../src/http-proxy.ts";
import { createOutboundProxy } from "../src/outbound.ts";
import { Recorder } from "../src/recorder.ts";
import type { SessionState } from "../src/types.ts";
import { UiServer } from "../src/ui-server.ts";
import { serve, until } from "./helpers/tools.ts";

async function setUp(
  t: TestContext,
  listener: http.RequestListener,
  serial = false,
) {
  const recorder = new Recorder();
  const app = http.createServer(listener);
  const gate = new SerialGate(serial);
  const appPort = await serve(t, app);
  const port = await serve(
    t,
    new HttpProxy({ appPort, recorder, gate }).createServer(),
  );
  return { recorder, app, gate, port, base: `http://127.0.0.1:${port}` };
}

test("method, body, headers and status pass through unchanged", async (t) => {
  const { recorder, base } = await setUp(t, async (req, res) => {
    const hash = createHash("sha256");
    for await (const chunk of req) hash.update(chunk as Buffer);
    res.setHeader("set-cookie", ["a=1", "b=2"]);
    res.writeHead(418, "Teapot", {
      "x-method": req.method,
      "x-host": req.headers.host,
    });
    res.end(hash.digest("hex"));
  });
  const body = Buffer.alloc(2_000_000, "x");
  const response = await fetch(`${base}/upload?x=1`, { method: "PUT", body });
  assert.equal(response.status, 418);
  assert.equal(response.headers.get("x-method"), "PUT");
  assert.equal(`http://${response.headers.get("x-host")}`, base);
  assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.equal(response.headers.get("x-queryfall-request"), "1");
  assert.equal(
    await response.text(),
    createHash("sha256").update(body).digest("hex"),
  );
  const [record] = recorder.requests();
  assert.deepEqual(
    [record?.method, record?.url, record?.status],
    ["PUT", "/upload?x=1", 418],
  );
  assert.equal(record?.bytes, 64);
});

test("the app gets a trace id, or keeps the one the caller sent", async (t) => {
  const { recorder, base } = await setUp(t, (req, res) => {
    res.end(
      JSON.stringify([req.headers.traceparent, req.headers["x-request-id"]]),
    );
  });
  const [generated, requestId] = (await (await fetch(base)).json()) as string[];
  assert.match(generated ?? "", /^00-[\da-f]{32}-[\da-f]{16}-01$/);
  assert.equal(requestId, recorder.requests()[0]?.traceId);
  const traceparent = `00-${"12".repeat(16)}-${"34".repeat(8)}-00`;
  const [kept] = (await (
    await fetch(base, { headers: { traceparent } })
  ).json()) as string[];
  assert.equal(kept, traceparent);
  assert.equal(recorder.requests()[1]?.traceId, "12".repeat(16));
});

test("a request that arrives before the app is ready waits for it", async (t) => {
  const recorder = new Recorder();
  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const { port: appPort } = reserve.address() as { port: number };
  reserve.close();
  await once(reserve, "close");
  const proxy = new HttpProxy({
    appPort,
    recorder,
    gate: new SerialGate(false),
  });
  const port = await serve(t, proxy.createServer());
  const pending = fetch(`http://127.0.0.1:${port}/`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const app = http.createServer((_req, res) => res.end("up"));
  t.after(() => app.close());
  app.listen(appPort, "127.0.0.1");
  assert.equal(await (await pending).text(), "up");
});

test("an app that is down gives a 502 with an explanation", async (t) => {
  const proxy = new HttpProxy({
    appPort: 1,
    recorder: new Recorder(),
    gate: new SerialGate(false),
    startTimeout: 1,
  });
  const port = await serve(t, proxy.createServer());
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(response.status, 502);
  assert.match(await response.text(), /did not answer/);
});

test("a crash halfway through a response is recorded and does not block serial mode", async (t) => {
  const { recorder, base } = await setUp(
    t,
    (req, res) => {
      if (req.url === "/ok") return res.end("ok");
      res.writeHead(200, { "content-length": "100" });
      res.write("partial");
      setTimeout(() => res.destroy(), 20);
    },
    true,
  );
  await assert.rejects(
    fetch(`${base}/crash`).then((response) => response.text()),
  );
  assert.equal(await (await fetch(`${base}/ok`)).text(), "ok");
  assert.ok(recorder.requests()[0]?.error);
});

test("a client that goes away frees the next request in serial mode", async (t) => {
  const { recorder, base } = await setUp(
    t,
    (req, res) => {
      if (req.url === "/ok") res.end("ok");
    },
    true,
  );
  const aborted = new AbortController();
  const hanging = fetch(`${base}/hang`, { signal: aborted.signal }).catch(
    () => "aborted",
  );
  await until(() => recorder.requests().length === 1, "request");
  const next = fetch(`${base}/ok`);
  aborted.abort();
  assert.equal(await hanging, "aborted");
  assert.equal(await (await next).text(), "ok");
  assert.equal(recorder.requests()[0]?.error, "the client disconnected");
});

test("an open event stream does not block serial mode", async (t) => {
  const { base } = await setUp(
    t,
    (req, res) => {
      if (req.url !== "/events") return res.end("ok");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
    },
    true,
  );
  const aborted = new AbortController();
  const stream = await fetch(`${base}/events`, { signal: aborted.signal });
  const first = await stream.body?.getReader().read();
  assert.equal(Buffer.from(first?.value ?? []).toString(), "data: 1\n\n");
  assert.equal(await (await fetch(`${base}/other`)).text(), "ok");
  aborted.abort();
});

test("upgraded connections are tunnelled in both directions", async (t) => {
  const { recorder, app, port } = await setUp(t, (_req, res) => res.end());
  app.on("upgrade", (req, socket) => {
    if (req.url === "/no") {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: Upgrade\r\n\r\n",
    );
    socket.pipe(socket);
  });
  const open = async (path: string) => {
    const socket = connect(port, "127.0.0.1");
    t.after(() => socket.destroy());
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString();
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\nhost: x\r\nupgrade: echo\r\nconnection: Upgrade\r\n\r\n`,
    );
    return { socket, text: () => text };
  };
  const echo = await open("/yes");
  await until(() => echo.text().includes("\r\n\r\n"), "upgrade");
  assert.match(echo.text(), /^HTTP\/1\.1 101 /);
  echo.socket.write("ping");
  await until(() => echo.text().endsWith("ping"), "echo");
  const refused = await open("/no");
  await until(() => refused.text().endsWith("no"), "refusal");
  assert.match(refused.text(), /^HTTP\/1\.1 403 /);
  assert.deepEqual(
    recorder.requests().map(({ status }) => status),
    [101, 403],
  );
});

async function outbound(t: TestContext) {
  const recorder = new Recorder();
  const proxyPort = await serve(
    t,
    createOutboundProxy({ recorder, keepValues: true }),
  );
  return { recorder, proxyPort };
}

/** Opens a CONNECT tunnel through the proxy. */
async function openTunnel(proxyPort: number, target: string) {
  const request = http
    .request({ port: proxyPort, method: "CONNECT", path: target })
    .end();
  const [response, socket] = await once(request, "connect");
  return { status: (response as http.IncomingMessage).statusCode, socket };
}

test("plain HTTP calls are recorded with their status and matched by trace header", async (t) => {
  const { recorder, proxyPort } = await outbound(t);
  const api = http.createServer((req, res) =>
    res.writeHead(201).end(`hello ${req.url}`),
  );
  const apiPort = await serve(t, api);
  recorder.beginRequest({ method: "GET", url: "/a", traceId: "a".repeat(32) });
  recorder.beginRequest({ method: "GET", url: "/b", traceId: "b".repeat(32) });
  const url = `http://127.0.0.1:${apiPort}/users/7?key=1`;
  const request = http
    .request({
      port: proxyPort,
      path: url,
      headers: {
        host: `127.0.0.1:${apiPort}`,
        traceparent: `00-${"a".repeat(32)}-${"0".repeat(16)}-01`,
      },
    })
    .end();
  const [response] = (await once(request, "response")) as [
    http.IncomingMessage,
  ];
  assert.equal(String(await response.toArray()), "hello /users/7?key=1");
  const [event] = recorder.request(1)?.events ?? [];
  assert.deepEqual(
    [event?.text, event?.result, event?.via],
    [`GET ${url}`, "201", "trace"],
  );
  assert.equal(event?.shape, `GET http://127.0.0.1:${apiPort}/users/*?key=?`);
});

test("plain HTTP inside a tunnel is recognised", async (t) => {
  const { recorder, proxyPort } = await outbound(t);
  const apiPort = await serve(
    t,
    http.createServer((req, res) => res.end(`path ${req.url}`)),
  );
  const { socket } = await openTunnel(proxyPort, `127.0.0.1:${apiPort}`);
  t.after(() => socket.destroy());
  let text = "";
  socket.on("data", (chunk: Buffer) => {
    text += chunk;
  });
  for (const path of ["/one", "/two"]) {
    socket.write(`GET ${path} HTTP/1.1\r\nhost: 127.0.0.1:${apiPort}\r\n\r\n`);
    await until(() => text.includes(`path ${path}`), path);
  }
  assert.deepEqual(
    recorder.unattributed().map((event) => event.text),
    [
      `GET http://127.0.0.1:${apiPort}/one`,
      `GET http://127.0.0.1:${apiPort}/two`,
    ],
  );
});

test("TLS calls stay encrypted: only host, size and time are recorded", async (t) => {
  const { recorder, proxyPort } = await outbound(t);
  // A pre-shared key gives a real TLS connection without a certificate in the repository.
  const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const psk = {
    ciphers: "PSK",
    minVersion: "TLSv1.2",
    maxVersion: "TLSv1.2",
  } as const;
  const api = tls.createServer({ ...psk, pskCallback: () => key }, (socket) => {
    socket.on("data", (data) => socket.write(`echo ${data}`));
    socket.on("error", () => {});
  });
  const target = `127.0.0.1:${await serve(t, api)}`;
  const { socket } = await openTunnel(proxyPort, target);
  const secure = tls.connect({
    ...psk,
    socket,
    checkServerIdentity: () => undefined,
    pskCallback: () => ({ psk: key, identity: "test" }),
  });
  t.after(() => secure.destroy());
  await once(secure, "secureConnect");
  secure.write("top secret");
  const [first] = await once(secure, "data");
  assert.equal(String(first), "echo top secret");
  await until(() => recorder.unattributed()[0]?.duration != null, "first call");

  secure.write("again");
  await once(secure, "data");
  await until(
    () => recorder.unattributed()[1]?.duration != null,
    "second call on the same tunnel",
  );
  const events = recorder.unattributed();
  assert.deepEqual(
    events.map((event) => event.text),
    [`HTTPS ${target}`, `HTTPS ${target}`],
  );
  assert.doesNotMatch(JSON.stringify(events), /secret/);
});

test("calls to a host that is down fail like they would without the proxy", async (t) => {
  const { recorder, proxyPort } = await outbound(t);
  const { status } = await openTunnel(proxyPort, "127.0.0.1:1");
  assert.equal(status, 502);
  const [response] = (await once(
    http.get({ port: proxyPort, path: "http://127.0.0.1:1/x" }),
    "response",
  )) as [http.IncomingMessage];
  assert.equal(response.statusCode, 502);
  response.resume();
  assert.ok(recorder.unattributed().every((event) => event.error));
});

async function inspector(t: TestContext) {
  const recorder = new Recorder();
  const faults = new FaultRules();
  const gate = new SerialGate(false);
  const ui = new UiServer({
    version: "1.0.0",
    recorder,
    faults,
    gate,
    appUrl: "http://localhost:1",
    targets: [],
    threshold: 5,
  });
  const port = await serve(t, ui.createServer());
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, init);
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    call(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
  return { recorder, faults, gate, port, call, post };
}

test("the API lists, shows and compares requests", async (t) => {
  const { recorder, call } = await inspector(t);
  for (const url of ["/a?x=1", "/b", "/a?x=2"]) {
    const record = recorder.beginRequest({
      method: "GET",
      url,
      traceId: url.padEnd(32, "0"),
    });
    recorder.endEvent(
      recorder.beginEvent({
        source: "redis",
        text: `GET ${url}`,
        shape: "GET *",
      }),
    );
    recorder.firstByte(record, 200);
    void recorder.endRequest(record);
  }
  const state = (await (await call("/api/state")).json()) as SessionState;
  assert.deepEqual(
    state.requests.map(({ id, url }) => [id, url]),
    [
      [1, "/a?x=1"],
      [2, "/b"],
      [3, "/a?x=2"],
    ],
  );
  const diff = (await (await call("/api/diff?a=1&b=3")).json()) as {
    sameCalls: boolean;
  };
  assert.equal(diff.sameCalls, true);
  assert.equal((await call("/api/requests/99")).status, 404);
  assert.equal((await call("/api/nope")).status, 404);
});

test("serial mode and fault rules can be changed while running", async (t) => {
  const { faults, gate, call, post } = await inspector(t);
  assert.equal((await post("/api/serial", { enabled: true })).status, 200);
  assert.equal(gate.enabled, true);
  assert.equal((await post("/api/serial", { enabled: "yes" })).status, 400);
  assert.equal(
    (await post("/api/faults", { action: "delay", ms: 50, match: "orders" }))
      .status,
    200,
  );
  assert.equal(faults.list()[0]?.match, "orders");
  const bad = await post("/api/faults", { action: "fail", match: "/(/" });
  assert.equal(bad.status, 400);
  assert.match(
    ((await bad.json()) as { error: string }).error,
    /regular expression/i,
  );
  assert.equal((await call("/api/faults/1", { method: "DELETE" })).status, 200);
  assert.equal((await call("/api/faults/1", { method: "DELETE" })).status, 404);
});

test("other sites cannot read or change anything", async (t) => {
  const { gate, port, post } = await inspector(t);
  const cross = await post(
    "/api/serial",
    { enabled: true },
    { origin: "https://evil.example" },
  );
  assert.equal(cross.status, 403);
  const form = await fetch(`http://127.0.0.1:${port}/api/serial`, {
    method: "POST",
    body: '{"enabled":true}',
  });
  assert.equal(form.status, 415);
  const rebound = http.get({
    port,
    path: "/api/state",
    headers: { host: "evil.example" },
  });
  const [response] = (await once(rebound, "response")) as [
    http.IncomingMessage,
  ];
  response.resume();
  assert.equal(response.statusCode, 403);
  assert.equal(gate.enabled, false);
});

test("the page is served with a strict content security policy", async (t) => {
  const { call } = await inspector(t);
  for (const path of ["/", "/app.js", "/styles.css", "/favicon.svg"]) {
    const response = await call(path);
    assert.equal(response.status, 200, path);
    assert.match(
      response.headers.get("content-security-policy") ?? "",
      /default-src 'none'/,
    );
    assert.ok((await response.text()).length > 100, path);
  }
  assert.equal((await call("/../package.json")).status, 404);
});

test("changes are announced on the stream", async (t) => {
  const { recorder, call } = await inspector(t);
  const aborted = new AbortController();
  const reader = (
    await call("/api/stream", { signal: aborted.signal })
  ).body?.getReader();
  await reader?.read();
  recorder.beginRequest({ method: "GET", url: "/", traceId: "a".repeat(32) });
  const { value } = (await reader?.read()) ?? {};
  assert.match(Buffer.from(value ?? []).toString(), /data: change/);
  aborted.abort();
});
