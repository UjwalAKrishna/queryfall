import { once } from "node:events";
import type { Server, Socket } from "node:net";
import { createServer } from "node:net";

/** Writes and waits when the other side is slow. Resolves even if the socket closes meanwhile. */
export async function writeAll(socket: Socket, data: Buffer): Promise<void> {
  if (data.length === 0 || socket.destroyed || socket.write(data)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolve();
    };
    socket.on("drain", done);
    socket.on("close", done);
  });
}

/** Resolves early, with false, if the socket closes. */
export function sleepWhileOpen(socket: Socket, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (open: boolean) => {
      clearTimeout(timer);
      socket.off("close", closed);
      resolve(open);
    };
    const closed = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    socket.on("close", closed);
  });
}

/** Forwards everything `from` sends through `transform`, one chunk at a time. */
export async function pump(
  from: Socket,
  to: Socket,
  transform: (chunk: Buffer) => Promise<void>,
): Promise<void> {
  try {
    for await (const chunk of from.iterator({ destroyOnReturn: false }))
      await transform(chunk as Buffer);
    to.end();
  } catch {
    // A reset or an aborted connection: close the other side the same way.
    to.destroy();
  }
}

/** Closes the server and every connection it still has. */
export function track(server: Server): () => Promise<void> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return async () => {
    const closed = server.listening ? once(server, "close") : Promise.resolve();
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  };
}

export async function listen(
  server: Server,
  port: number,
  host = "127.0.0.1",
): Promise<number> {
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no TCP address");
  return address.port;
}

/** Browsers may resolve "localhost" to either loopback address, so listen on both if possible. */
export async function listenLoopback(
  create: () => Server,
  port: number,
): Promise<{ port: number; close: () => Promise<void> }> {
  const main = create();
  const closeMain = track(main);
  const actual = await listen(main, port);
  const second = create();
  const closeSecond = track(second);
  try {
    await listen(second, actual, "::1");
  } catch {
    // No IPv6 loopback, or the port is taken there. IPv4 is enough.
    return { port: actual, close: closeMain };
  }
  return {
    port: actual,
    close: async () => {
      await Promise.all([closeMain(), closeSecond()]);
    },
  };
}

export async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server, 0);
  server.close();
  await once(server, "close");
  return port;
}
