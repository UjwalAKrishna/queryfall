import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export interface Address {
  host: string;
  port: number;
}

export type Target =
  | { ok: true; address: Address; rewrite: (port: number) => string }
  | { ok: false; reason: string };

/** scheme, user info, host, port, rest. The password may contain any character except "/?#". */
const URL_PARTS =
  /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*@)?(\[[^\]]+\]|[^:/?#,]*)(?::(\d+))?([/?#].*)?$/i;

interface Kind {
  scheme: RegExp;
  secure: RegExp;
  port: number;
  label: string;
}

const POSTGRES: Kind = {
  scheme: /^postgres(?:ql)?(?:\+\w+)?$/i,
  secure:
    /[?&]sslmode=(?:require|verify-ca|verify-full)\b|[?&]ssl=(?:true|1)\b/i,
  port: 5432,
  label: "Postgres",
};

const REDIS: Kind = {
  scheme: /^rediss?$/i,
  secure: /^rediss:/i,
  port: 6379,
  label: "Redis",
};

function parseTarget(
  url: string,
  kind: Kind,
  fixRest: (rest: string) => string,
): Target {
  const parts = URL_PARTS.exec(url.trim());
  if (!parts)
    return { ok: false, reason: `not a ${kind.label} URL with a single host` };
  const [, scheme = "", user = "", host = "", port, rest = ""] = parts;
  if (!kind.scheme.test(scheme)) {
    return {
      ok: false,
      reason: `${scheme}:// is not supported, only ${kind.label}`,
    };
  }
  if (kind.secure.test(url.trim())) {
    return {
      ok: false,
      reason: "the URL asks for TLS, which is not supported",
    };
  }
  if (host === "" || /[?&]host=/i.test(rest)) {
    return { ok: false, reason: "Unix sockets are not supported" };
  }
  return {
    ok: true,
    address: {
      host: host.replace(/^\[|\]$/g, ""),
      port: port ? Number(port) : kind.port,
    },
    rewrite: (local) => `${scheme}://${user}127.0.0.1:${local}${fixRest(rest)}`,
  };
}

export function parsePostgresUrl(url: string): Target {
  return parseTarget(url, POSTGRES, (rest) =>
    rest.replace(/([?&]sslmode=)(?:allow|prefer)\b/i, "$1disable"),
  );
}

export function parseRedisUrl(url: string): Target {
  return parseTarget(url, REDIS, (rest) => rest);
}

/** Looks in the environment first and then in the env file, like most dotenv loaders. */
export function findVariable(
  name: string,
  env: NodeJS.ProcessEnv,
  envFile: string,
): { value: string; from: string } | null {
  if (env[name]) return { value: env[name], from: "environment" };
  if (!existsSync(envFile)) return null;
  const value = parseEnv(readFileSync(envFile, "utf8"))[name];
  return value ? { value, from: envFile } : null;
}
