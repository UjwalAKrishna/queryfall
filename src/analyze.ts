import type {
  CaptureEvent,
  DiffRow,
  Group,
  RequestDetail,
  RequestDiff,
  RequestRecord,
  RequestSummary,
} from "./types.ts";

/** Statements that repeat for good reasons and say nothing about an N+1. */
const HOUSEKEEPING = {
  postgres:
    /^(?:(?:begin|start|commit|end|rollback|savepoint|release|set|reset|discard|show|deallocate)\b|select \?$|select pg_advisory_unlock_all\(\); close all\b)/i,
  redis: /^(?:PING|MULTI|EXEC|(?:HELLO|AUTH|CLIENT|SELECT)\b.*)$/,
  http: null,
};

export function groupEvents(
  events: CaptureEvent[],
  threshold: number,
): Group[] {
  const groups = new Map<string, { group: Group; values: Set<string> }>();
  for (const event of events) {
    const key = `${event.source}\n${event.shape}`;
    let entry = groups.get(key);
    if (!entry) {
      const group: Group = {
        source: event.source,
        shape: event.shape,
        count: 0,
        time: 0,
        distinct: 0,
        repeated: false,
        eventIds: [],
      };
      entry = { group, values: new Set() };
      groups.set(key, entry);
    }
    entry.group.count++;
    entry.group.time += event.duration ?? 0;
    entry.group.eventIds.push(event.id);
    entry.values.add(JSON.stringify([event.text, event.params ?? []]));
  }
  return [...groups.values()].map(({ group, values }) => {
    group.distinct = values.size;
    group.repeated =
      group.count >= threshold &&
      !HOUSEKEEPING[group.source]?.test(group.shape);
    return group;
  });
}

/** Time during which at least one call was running, so parallel calls are not counted twice. */
export function busyTime(events: CaptureEvent[]): number {
  const spans = events
    .filter((event) => event.duration !== null)
    .map(
      (event) =>
        [event.start, event.start + (event.duration as number)] as const,
    )
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const [from, to] of spans) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

export function summarize(
  request: RequestRecord,
  threshold: number,
): RequestSummary {
  const { events } = request;
  const count = (test: (event: CaptureEvent) => boolean) =>
    events.filter(test).length;
  const summary: RequestSummary = {
    id: request.id,
    method: request.method,
    url: request.url,
    startedAt: request.startedAt,
    status: request.status,
    duration: request.duration,
    queued: request.queued,
    counts: {
      postgres: count((event) => event.source === "postgres"),
      redis: count((event) => event.source === "redis"),
      http: count((event) => event.source === "http"),
    },
    callTime: busyTime(events),
    exact: count((event) => event.confidence === "exact"),
    probable: count((event) => event.confidence === "probable"),
    failed: count((event) => event.error !== undefined),
    repeated: groupEvents(events, threshold)
      .filter((group) => group.repeated)
      .reduce((sum, group) => sum + group.count, 0),
  };
  if (request.error !== undefined) summary.error = request.error;
  return summary;
}

export function describe(
  request: RequestRecord,
  threshold: number,
): RequestDetail {
  return {
    ...request,
    summary: summarize(request, threshold),
    groups: groupEvents(request.events, threshold),
  };
}

function requestKey(request: { method: string; url: string }): string {
  return `${request.method} ${request.url.split("?")[0]}`;
}

const ORDER = { added: 0, removed: 1, changed: 2, same: 3 };

/** Compares two requests by the shapes they called and how often. */
export function diffRequests(
  a: RequestRecord,
  b: RequestRecord,
  threshold: number,
): RequestDiff {
  const rows = new Map<string, DiffRow>();
  const collect = (record: RequestRecord, side: "A" | "B") => {
    for (const group of groupEvents(record.events, threshold)) {
      const key = `${group.source}\n${group.shape}`;
      const row = rows.get(key) ?? {
        source: group.source,
        shape: group.shape,
        status: "same",
        countA: 0,
        countB: 0,
        timeA: 0,
        timeB: 0,
      };
      row[`count${side}`] = group.count;
      row[`time${side}`] = group.time;
      rows.set(key, row);
    }
  };
  collect(a, "A");
  collect(b, "B");
  for (const row of rows.values()) {
    if (row.countA === 0) row.status = "added";
    else if (row.countB === 0) row.status = "removed";
    else if (row.countA !== row.countB) row.status = "changed";
  }
  const sorted = [...rows.values()].sort(
    (x, y) =>
      ORDER[x.status] - ORDER[y.status] ||
      Math.abs(y.countB - y.countA) - Math.abs(x.countB - x.countA),
  );
  return {
    a: summarize(a, threshold),
    b: summarize(b, threshold),
    sameRequest: requestKey(a) === requestKey(b),
    sameCalls: sorted.every((row) => row.status === "same"),
    rows: sorted,
  };
}
