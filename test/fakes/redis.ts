import { createServer, type Server, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { CommandParser } from "../../src/redis/protocol.ts";

export interface FakeRedisOptions {
  store?: Map<string, string>;
  password?: string;
  /** Commands in the order the server ran them. */
  log?: string[];
  delay?: number;
  /** Refuse HELLO, as servers before Redis 6 do. */
  resp2Only?: boolean;
}

/** Connections that switched to RESP3 with HELLO 3. */
const resp3 = new WeakSet<Socket>();

const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const push = (socket: Socket) => (resp3.has(socket) ? ">" : "*");

/** A small Redis: strings, MULTI, pub/sub, AUTH and HELLO, over RESP2 and RESP3. */
export function createFakeRedis(options: FakeRedisOptions = {}): Server {
  const store = options.store ?? new Map<string, string>();
  const subscribers = new Map<string, Set<Socket>>();

  const run = (socket: Socket, name: string, args: string[]): string => {
    const [key = "", value = ""] = args;
    const nil = resp3.has(socket) ? "_\r\n" : "$-1\r\n";
    const lookUp = (name: string) => {
      const found = store.get(name);
      return found === undefined ? nil : bulk(found);
    };
    switch (name) {
      case "PING":
        return "+PONG\r\n";
      case "INFO":
        return bulk("# Server\r\nredis_version:7.4.0\r\nloading:0\r\n");
      case "SELECT":
      case "CLIENT":
      case "FLUSHALL":
        return "+OK\r\n";
      case "GET":
        return lookUp(key);
      case "MGET":
        return `*${args.length}\r\n${args.map(lookUp).join("")}`;
      case "SET":
      case "SETEX":
        store.set(key, name === "SETEX" ? (args[2] ?? "") : value);
        return "+OK\r\n";
      case "INCR":
      case "INCRBY": {
        const step = name === "INCRBY" ? Number(value) : 1;
        const next = Number(store.get(key) ?? 0) + step;
        if (Number.isNaN(next))
          return "-ERR value is not an integer or out of range\r\n";
        store.set(key, String(next));
        return `:${next}\r\n`;
      }
      case "SUBSCRIBE":
        return args
          .map((channel, index) => {
            const members = subscribers.get(channel) ?? new Set();
            subscribers.set(channel, members.add(socket));
            return `${push(socket)}3\r\n${bulk("subscribe")}${bulk(channel)}:${index + 1}\r\n`;
          })
          .join("");
      case "PUBLISH": {
        const members = subscribers.get(key) ?? new Set();
        for (const member of members) {
          member.write(
            `${push(member)}3\r\n${bulk("message")}${bulk(key)}${bulk(value)}`,
          );
        }
        return `:${members.size}\r\n`;
      }
      default:
        return `-ERR unknown command '${name}'\r\n`;
    }
  };

  return createServer((socket) => {
    const parser = new CommandParser();
    let queue: { name: string; args: string[] }[] | null = null;
    let aborted = false;
    let allowed = options.password === undefined;
    socket.on("error", () => socket.destroy());

    const answer = (name: string, args: string[]): string => {
      if (name === "AUTH") {
        allowed = args.at(-1) === options.password;
        return allowed
          ? "+OK\r\n"
          : "-WRONGPASS invalid username-password pair\r\n";
      }
      if (name === "HELLO" && !options.resp2Only) {
        if (args[1]?.toUpperCase() === "AUTH")
          allowed = args[3] === options.password;
        if (!allowed) return "-WRONGPASS invalid username-password pair\r\n";
        if (args[0] === "3") resp3.add(socket);
        const version = resp3.has(socket) ? 3 : 2;
        const fields = [
          `${bulk("server")}${bulk("redis")}`,
          `${bulk("version")}${bulk("7.4.0")}`,
          `${bulk("proto")}:${version}\r\n`,
          `${bulk("role")}${bulk("master")}`,
        ];
        const head =
          version === 3 ? `%${fields.length}` : `*${fields.length * 2}`;
        return `${head}\r\n${fields.join("")}`;
      }
      if (!allowed) return "-NOAUTH Authentication required.\r\n";
      if (name === "MULTI") {
        queue = [];
        aborted = false;
        return "+OK\r\n";
      }
      if (name === "EXEC") {
        const commands = queue ?? [];
        queue = null;
        if (aborted)
          return "-EXECABORT Transaction discarded because of previous errors.\r\n";
        const replies = commands.map((command) =>
          run(socket, command.name, command.args),
        );
        return `*${replies.length}\r\n${replies.join("")}`;
      }
      if (queue) {
        if (/\./.test(name)) {
          aborted = true;
          return `-ERR unknown command '${name}'\r\n`;
        }
        queue.push({ name, args });
        return "+QUEUED\r\n";
      }
      return run(socket, name, args);
    };

    const serve = async () => {
      for await (const chunk of socket) {
        for (const command of parser.push(chunk as Buffer)) {
          const [name = "", ...args] = command.args.map((arg) =>
            arg.toString("utf8"),
          );
          options.log?.push([name.toUpperCase(), ...args].join(" "));
          if (options.delay) await sleep(options.delay);
          socket.write(answer(name.toUpperCase(), args));
        }
      }
    };
    void serve().catch(() => socket.destroy());
  });
}
