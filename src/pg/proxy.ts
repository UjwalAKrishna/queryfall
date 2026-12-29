import { connect, createServer, type Server, type Socket } from "node:net";
import { pump, sleepWhileOpen, writeAll } from "../net.ts";
import type { Address } from "../targets.ts";
import {
  CANCEL_REQUEST,
  Framer,
  GSS_REQUEST,
  SSL_REQUEST,
} from "./protocol.ts";
import { PgSession, type SessionOptions } from "./session.ts";

export interface PgProxyOptions extends SessionOptions {
  target: Address;
  /** Called when a connection stops being recorded. */
  warn: (message: string) => void;
}

/** Sits between the app and Postgres. Bytes pass through unchanged unless a fault rule matches. */
export function createPgProxy(options: PgProxyOptions): Server {
  return createServer({ allowHalfOpen: true }, (client) =>
    handle(client, options),
  );
}

function handle(client: Socket, options: PgProxyOptions): void {
  const upstream = connect({ ...options.target, allowHalfOpen: true });
  const session = new PgSession(options);
  const fromClient = new Framer();
  const fromServer = new Framer();
  let phase: "startup" | "messages" | "raw" = "startup";
  let startup = Buffer.alloc(0);

  client.setNoDelay(true);
  upstream.setNoDelay(true);
  client.on("error", () => upstream.destroy());
  upstream.on("error", (error) => {
    session.close(error.message);
    client.destroy();
  });
  client.on("close", () => session.close());
  upstream.on("close", () => session.close());

  const giveUp = (error: unknown) => {
    phase = "raw";
    session.close("not recorded any further");
    options.warn(
      `a Postgres connection is no longer recorded: ${(error as Error).message}`,
    );
  };

  /** Startup packets have no type byte. Returns what is left after the last of them. */
  const readStartup = async (chunk: Buffer): Promise<Buffer> => {
    startup = Buffer.concat([startup, chunk]);
    while (startup.length >= 8) {
      const length = startup.readUInt32BE(0);
      const code = startup.readUInt32BE(4);
      if (code === SSL_REQUEST || code === GSS_REQUEST) {
        // Encryption would hide the queries. "N" tells the client to go on without it.
        startup = startup.subarray(8);
        await writeAll(client, Buffer.from("N"));
        continue;
      }
      if (length < 8 || (code >>> 16 !== 3 && code !== CANCEL_REQUEST)) {
        giveUp(new Error("unknown startup packet"));
        return startup;
      }
      if (startup.length < length) break;
      await writeAll(upstream, startup.subarray(0, length));
      phase = code === CANCEL_REQUEST ? "raw" : "messages";
      return startup.subarray(length);
    }
    return Buffer.alloc(0);
  };

  void pump(client, upstream, async (received) => {
    const chunk = phase === "startup" ? await readStartup(received) : received;
    if (phase !== "messages") {
      if (phase === "raw") {
        await writeAll(
          upstream,
          Buffer.concat([fromClient.remainder(), chunk]),
        );
      }
      return;
    }
    let out: Buffer[] = [];
    try {
      for (const frame of fromClient.push(chunk)) {
        const step = session.fromClient(frame);
        if (step.delay > 0) {
          await writeAll(upstream, Buffer.concat(out));
          out = [];
          if (!(await sleepWhileOpen(client, step.delay))) return;
        }
        out.push(step.raw);
      }
    } catch (error) {
      giveUp(error);
      out.push(fromClient.remainder());
    }
    await writeAll(upstream, Buffer.concat(out));
  });

  void pump(upstream, client, async (chunk) => {
    if (phase === "raw") {
      await writeAll(client, Buffer.concat([fromServer.remainder(), chunk]));
      return;
    }
    const out: Buffer[] = [];
    try {
      for (const frame of fromServer.push(chunk))
        out.push(session.fromServer(frame));
    } catch (error) {
      giveUp(error);
      out.push(fromServer.remainder());
    }
    await writeAll(client, Buffer.concat(out));
  });
}
