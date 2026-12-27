import { connect, createServer, type Server, type Socket } from "node:net";
import { pump, sleepWhileOpen, writeAll } from "../net.ts";
import type { Address } from "../targets.ts";
import { CommandParser, ReplyParser } from "./protocol.ts";
import { RedisSession, type RedisSessionOptions } from "./session.ts";

export interface RedisProxyOptions extends RedisSessionOptions {
  target: Address;
  /** Called when a connection stops being recorded. */
  warn: (message: string) => void;
}

/** Sits between the app and Redis. Bytes pass through unchanged unless a fault rule matches. */
export function createRedisProxy(options: RedisProxyOptions): Server {
  return createServer({ allowHalfOpen: true }, (client) =>
    handle(client, options),
  );
}

function handle(client: Socket, options: RedisProxyOptions): void {
  const upstream = connect({ ...options.target, allowHalfOpen: true });
  const commands = new CommandParser();
  const session = new RedisSession(options, new ReplyParser());

  client.setNoDelay(true);
  upstream.setNoDelay(true);
  client.on("error", () => upstream.destroy());
  upstream.on("error", (error) => {
    session.close(error.message);
    client.destroy();
  });
  client.on("close", () => session.close());
  upstream.on("close", () => session.close());

  const giveUp = (error: unknown): Buffer => {
    options.warn(
      `a Redis connection is no longer recorded: ${(error as Error).message}`,
    );
    return session.giveUp();
  };

  void pump(client, upstream, async (chunk) => {
    if (!session.recording) {
      await writeAll(upstream, Buffer.concat([commands.remainder(), chunk]));
      return;
    }
    let out: Buffer[] = [];
    try {
      for (const { args, raw } of commands.push(chunk)) {
        const step = session.command(args, raw);
        if (step.delay > 0) {
          await writeAll(upstream, Buffer.concat(out));
          out = [];
          if (!(await sleepWhileOpen(client, step.delay))) return;
        }
        out.push(step.raw);
      }
    } catch (error) {
      await writeAll(client, giveUp(error));
      out.push(commands.remainder());
    }
    await writeAll(upstream, Buffer.concat(out));
  });

  void pump(upstream, client, async (chunk) => {
    let out: Buffer;
    try {
      out = session.replies(chunk);
    } catch (error) {
      out = Buffer.concat([giveUp(error), chunk]);
    }
    await writeAll(client, out);
  });
}
