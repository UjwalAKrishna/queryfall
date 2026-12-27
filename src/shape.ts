export interface SqlScan {
  shape: string;
  comments: string[];
}

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const NUMBER = /(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)/iy;
const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;

function matchAt(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? null;
}

/** Index just after a quoted run that starts at `start`. Doubled quotes stay inside it. */
function endOfQuoted(
  sql: string,
  start: number,
  quote: string,
  backslash: boolean,
): number {
  let i = start + 1;
  while (i < sql.length) {
    if (backslash && sql[i] === "\\") i += 2;
    else if (sql[i] !== quote) i++;
    else if (sql[i + 1] === quote) i += 2;
    else return i + 1;
  }
  return sql.length;
}

/** Postgres block comments nest. */
function endOfBlockComment(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    if (sql.startsWith("/*", i)) {
      depth++;
      i += 2;
    } else if (sql.startsWith("*/", i)) {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else i++;
  }
  return sql.length;
}

/** Replaces every value in a statement with "?" and collects its comments. */
export function scanSql(sql: string): SqlScan {
  const comments: string[] = [];
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const char = sql[i] as string;
    if (char === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i);
      const end = newline < 0 ? sql.length : newline;
      comments.push(sql.slice(i + 2, end));
      out += " ";
      i = end;
    } else if (char === "/" && sql[i + 1] === "*") {
      const end = endOfBlockComment(sql, i);
      comments.push(sql.slice(i + 2, end).replace(/\*\/$/, ""));
      out += " ";
      i = end;
    } else if (char === "'") {
      out += "?";
      i = endOfQuoted(sql, i, "'", false);
    } else if (char === '"') {
      const end = endOfQuoted(sql, i, '"', false);
      out += sql.slice(i, end);
      i = end;
    } else if (char === "$") {
      const tag = matchAt(DOLLAR_TAG, sql, i);
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        out += "?";
        i = close < 0 ? sql.length : close + tag.length;
      } else {
        const digits = matchAt(/\d+/y, sql, i + 1);
        out += digits ? "?" : char;
        i += 1 + (digits?.length ?? 0);
      }
    } else if (/[\d.]/.test(char)) {
      const number = matchAt(NUMBER, sql, i);
      out += number ? "?" : char;
      i += number?.length ?? 1;
    } else {
      const word = matchAt(WORD, sql, i);
      if (word && sql[i + word.length] === "'" && /^(?:e|b|x|n)$/i.test(word)) {
        out += "?";
        i = endOfQuoted(sql, i + word.length, "'", /^e$/i.test(word));
      } else {
        out += word ?? char;
        i += word?.length ?? 1;
      }
    }
  }
  const shape = out
    .replace(/\s+/g, " ")
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, "(?, ...)")
    .replace(/(\(\?(?:, \.\.\.)?\))(?:\s*,\s*\(\?(?:, \.\.\.)?\))+/g, "$1, ...")
    .replace(/\s*;?\s*$/, "")
    .trim();
  return { shape, comments };
}

const UUID = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gi;
const LONG_HEX = /\b(?=[a-f]*\d)[\da-f]{16,}\b/gi;

function maskIds(text: string): string {
  return text.replace(UUID, "*").replace(LONG_HEX, "*").replace(/\d+/g, "*");
}

/** "GET user:42" and "GET user:43" both become "GET user:*". */
export function redisShape(args: string[]): string {
  const [command = "", key] = args;
  const name = command.toUpperCase();
  if (key === undefined) return name;
  const more = args.length > 2 ? " ..." : "";
  return `${name} ${maskIds(key)}${more}`;
}

/** Drops the query string values and the ids in the path. */
export function urlShape(method: string, url: string): string {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (!parsed) return `${method} ${url}`;
  const names = [...new Set(parsed.searchParams.keys())]
    .map((name) => `${name}=?`)
    .join("&");
  return `${method} ${parsed.origin}${maskIds(parsed.pathname)}${names ? `?${names}` : ""}`;
}
