import type {
  RequestDetail,
  RequestDiff,
  RequestSummary,
  Source,
} from "./types.ts";

const LABELS: Record<Source, string> = {
  postgres: "sql",
  redis: "redis",
  http: "http",
};

/** Styles text for a terminal, or leaves it alone. */
export type Paint = (
  style: "dim" | "bold" | "red" | "green" | "yellow" | "cyan",
  text: string,
) => string;

const CODES = { dim: 2, bold: 1, red: 31, green: 32, yellow: 33, cyan: 36 };

export function painter(color: boolean): Paint {
  return (style, text) =>
    color ? `\u001b[${CODES[style]}m${text}\u001b[0m` : text;
}

export function useColor(
  stream: NodeJS.WriteStream,
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR) return env.FORCE_COLOR !== "0";
  return stream.isTTY === true;
}

/** Control characters in captured text must not reach the terminal. */
export function clean(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
  return text.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

export function ms(value: number | null): string {
  if (value === null) return "...";
  return value < 10 ? `${value.toFixed(1)} ms` : `${Math.round(value)} ms`;
}

function cut(text: string, width: number): string {
  const line = clean(text);
  return line.length > width
    ? `${line.slice(0, Math.max(1, width - 3))}...`
    : line;
}

function calls(summary: RequestSummary): string {
  const parts = (Object.keys(LABELS) as Source[])
    .filter((source) => summary.counts[source] > 0)
    .map((source) => `${summary.counts[source]} ${LABELS[source]}`);
  return parts.length > 0 ? parts.join(", ") : "no calls";
}

function status(summary: RequestSummary, paint: Paint): string {
  if (summary.status === null)
    return paint("dim", summary.error ? "err" : "...");
  return paint(
    summary.status >= 500 ? "red" : summary.status >= 400 ? "yellow" : "green",
    String(summary.status),
  );
}

export function requestLine(summary: RequestSummary, paint: Paint): string {
  const notes = [
    summary.repeated > 0
      ? paint("yellow", `N+1: ${summary.repeated} repeated calls`)
      : "",
    summary.failed > 0 ? paint("red", `${summary.failed} failed`) : "",
    summary.probable > 0 ? paint("dim", `${summary.probable} probable`) : "",
  ].filter(Boolean);
  const head = `${paint("dim", `#${summary.id}`)} ${status(summary, paint)} ${summary.method} ${clean(summary.url)}`;
  return [head, ms(summary.duration), calls(summary), ...notes].join("  ");
}

const BAR = 24;

function bar(start: number, duration: number | null, total: number): string {
  if (total <= 0) return " ".repeat(BAR);
  const from = Math.min(
    BAR - 1,
    Math.max(0, Math.floor((start / total) * BAR)),
  );
  const size = Math.max(
    1,
    Math.round(((duration ?? total - start) / total) * BAR),
  );
  return `${" ".repeat(from)}${"█".repeat(Math.min(size, BAR - from))}`.padEnd(
    BAR,
  );
}

export function formatRequest(
  detail: RequestDetail,
  paint: Paint,
  width = 110,
): string {
  const { summary, events, groups } = detail;
  const lines = [requestLine(summary, paint)];
  const repeated = groups.filter((group) => group.repeated);
  if (repeated.length > 0) {
    lines.push("", paint("bold", "Repeated calls (N+1)"));
    for (const group of repeated) {
      const values =
        group.distinct === 1
          ? "same values every time"
          : `${group.distinct} different values`;
      lines.push(
        `  ${paint("yellow", `${group.count}x`)} ${cut(group.shape, width - 45)}  ${ms(group.time)}  ${paint("dim", values)}`,
      );
    }
  }
  if (events.length > 0) {
    const end = Math.max(
      detail.duration ?? 0,
      ...events.map(
        (event) => event.start - detail.start + (event.duration ?? 0),
      ),
    );
    lines.push("", paint("bold", "Waterfall"));
    for (const event of events) {
      const time = `${ms(event.start - detail.start).padStart(8)} ${ms(event.duration).padStart(8)}`;
      const how =
        event.confidence === "exact"
          ? paint("green", "exact   ")
          : paint("dim", "probable");
      const graph = paint(
        "cyan",
        bar(event.start - detail.start, event.duration, end),
      );
      const notes = [
        event.error ? paint("red", clean(event.error)) : "",
        event.fault ? paint("yellow", event.fault) : "",
      ].filter(Boolean);
      const text = cut(event.text, width - 66);
      lines.push(
        `  ${time} ${graph} ${how} ${LABELS[event.source].padEnd(5)} ${[text, ...notes].join("  ")}`,
      );
    }
  }
  if (detail.dropped > 0)
    lines.push(`  ${detail.dropped} more calls were not kept`);
  return lines.join("\n");
}

const MARKS = { added: "+", removed: "-", changed: "~", same: " " } as const;
const MARK_STYLE = {
  added: "red",
  removed: "green",
  changed: "yellow",
  same: "dim",
} as const;

export function formatDiff(
  diff: RequestDiff,
  paint: Paint,
  width = 110,
): string {
  const lines = [
    `a ${requestLine(diff.a, paint)}`,
    `b ${requestLine(diff.b, paint)}`,
  ];
  if (!diff.sameRequest)
    lines.push(
      paint(
        "yellow",
        "These are not the same request (method or path differ).",
      ),
    );
  lines.push("");
  if (diff.sameCalls) lines.push("Both requests made the same calls.");
  for (const row of diff.rows) {
    if (row.status === "same") continue;
    const counts = `${row.countA} -> ${row.countB}`.padEnd(11);
    const time = (count: number, value: number) =>
      count > 0 ? ms(value) : "-";
    const times =
      `${time(row.countA, row.timeA)} -> ${time(row.countB, row.timeB)}`.padEnd(
        20,
      );
    const mark = paint(MARK_STYLE[row.status], MARKS[row.status]);
    lines.push(
      `${mark} ${counts} ${times} ${LABELS[row.source].padEnd(5)} ${cut(row.shape, width - 42)}`,
    );
  }
  return lines.join("\n");
}
