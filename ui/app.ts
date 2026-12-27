import type {
  CaptureEvent,
  FaultRule,
  Group,
  RequestDetail,
  RequestDiff,
  RequestSummary,
  SessionState,
  Source,
} from "../src/types.ts";

type Child = Node | string | null | false | undefined;
type Props = Record<
  string,
  string | number | boolean | ((event: Event) => void) | undefined
>;

const LABELS: Record<Source, string> = {
  postgres: "SQL",
  redis: "Redis",
  http: "HTTP",
};
const SOURCES = Object.keys(LABELS) as Source[];

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element #${id}`);
  return element as T;
}

/** Creates an element. Text always goes in as text, never as HTML. */
function h(tag: string, props: Props = {}, ...children: Child[]): HTMLElement {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") element.addEventListener(name, value);
    else element.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children) if (child) element.append(child);
  return element;
}

async function call<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`api/${path}`, init);
  const value = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}

function ms(value: number | null): string {
  if (value === null) return "running";
  return value < 10 ? `${value.toFixed(1)} ms` : `${Math.round(value)} ms`;
}

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;
const pathOf = (request: RequestSummary) =>
  `${request.method} ${request.url.split("?")[0]}`;

type View =
  | { name: "request"; id: number }
  | { name: "diff"; a: number; b: number }
  | { name: "unattributed" }
  | { name: "empty" };

let state: SessionState | null = null;
let view: View = readView();
/** Calls whose details are open. */
const open = new Set<number>();
let grouped = false;
/** Number of the latest drawing; an older one that finishes late must not replace it. */
let drawing = 0;
let lastDetail = "";

function readView(): View {
  const [name = "", a, b] = location.hash.slice(1).split("/");
  if (name === "request" && a) return { name, id: Number(a) };
  if (name === "diff" && a && b) return { name, a: Number(a), b: Number(b) };
  if (name === "unattributed") return { name };
  return { name: "empty" };
}

function statusText(request: RequestSummary): HTMLElement {
  const { status, error } = request;
  const tone =
    status === null || status >= 500 ? "bad" : status >= 400 ? "warn" : "good";
  if (status === null && !error)
    return h("span", { class: "status muted" }, "...");
  return h(
    "span",
    { class: `status ${tone}` },
    status === null ? "ERR" : String(status),
  );
}

function counts(request: RequestSummary): HTMLElement[] {
  return SOURCES.filter((source) => request.counts[source] > 0).map((source) =>
    h(
      "span",
      { class: "count", "data-source": source },
      `${request.counts[source]} ${LABELS[source]}`,
    ),
  );
}

function drawChrome(current: SessionState): void {
  const link = byId<HTMLAnchorElement>("app-link");
  link.href = current.appUrl;
  link.textContent = current.appUrl.replace("http://", "");
  byId("targets").replaceChildren(
    ...current.targets.map(({ name, active, detail }) =>
      h(
        "li",
        { class: active ? "" : "off", title: detail },
        active ? name : `${name}: off`,
      ),
    ),
  );
  byId<HTMLInputElement>("serial").checked = current.serial;
  const { faults } = current;
  byId("faults-toggle").textContent =
    faults.length > 0 ? `Faults (${faults.length})` : "Faults";
  byId("fault-list").replaceChildren(...faults.map(faultItem));
  const unattributed = byId("unattributed");
  unattributed.hidden = current.unattributed === 0;
  unattributed.textContent = `${plural(current.unattributed, "call")} outside any request`;
}

function faultItem(rule: FaultRule): HTMLElement {
  const remove = () =>
    void act(call<SessionState>(`faults/${rule.id}`, "DELETE"));
  return h(
    "li",
    {},
    h(
      "button",
      {
        type: "button",
        click: remove,
        "aria-label": `Remove rule ${rule.match}`,
      },
      "Remove",
    ),
    h("span", {}, rule.action === "fail" ? "Fail" : `Delay ${rule.ms} ms`),
    h("code", { title: rule.match }, rule.match),
    h("span", { class: "muted" }, `matched ${plural(rule.hits, "time")}`),
  );
}

function drawList(current: SessionState): void {
  const filter = byId<HTMLInputElement>("filter").value.trim().toLowerCase();
  const shown = current.requests
    .filter((request) =>
      `${request.method} ${request.url} ${request.status ?? ""}`
        .toLowerCase()
        .includes(filter),
    )
    .reverse();
  const list = byId("requests");
  const focused = (document.activeElement as HTMLElement | null)?.dataset
    .request;
  list.replaceChildren(...shown.map(requestItem));
  if (focused)
    list.querySelector<HTMLElement>(`[data-request="${focused}"]`)?.focus();
  if (shown.length === 0 && filter)
    list.append(h("li", { class: "empty" }, "No request matches."));
}

function requestItem(request: RequestSummary): HTMLElement {
  const selected =
    (view.name === "request" && view.id === request.id) ||
    (view.name === "diff" && (view.a === request.id || view.b === request.id));
  const go = () => {
    location.hash = `request/${request.id}`;
  };
  return h(
    "li",
    {},
    h(
      "button",
      {
        type: "button",
        click: go,
        "data-request": request.id,
        "aria-current": selected && "true",
      },
      statusText(request),
      h(
        "span",
        { class: "url", title: request.url },
        `${request.method} ${request.url}`,
      ),
      h("span", { class: "time" }, ms(request.duration)),
      h(
        "span",
        { class: "meta" },
        h("span", {}, `#${request.id}`),
        ...counts(request),
        request.repeated > 0 && h("span", { class: "flag" }, "N+1"),
        request.failed > 0 &&
          h("span", { class: "bad" }, `${request.failed} failed`),
      ),
    ),
  );
}

function matching(summary: RequestSummary): HTMLElement | null {
  const total = summary.exact + summary.probable;
  if (total === 0) return null;
  if (summary.probable === 0) {
    return h(
      "div",
      { class: "notice exact" },
      total === 1
        ? "The call was matched exactly to this request."
        : `All ${total} calls were matched exactly to this request.`,
    );
  }
  const text =
    summary.exact === 0
      ? `${plural(total, "call")} matched by time only, so some may belong to another request.`
      : `${summary.probable} of ${plural(total, "call")} matched by time only and may belong to another request.`;
  const turnOn = () =>
    void act(call<SessionState>("serial", "POST", { enabled: true }));
  return h(
    "div",
    { class: "notice" },
    h("span", {}, h("b", {}, "Probable. "), text),
    state?.serial
      ? null
      : h(
          "button",
          { type: "button", click: turnOn },
          "Use serial mode for the next requests",
        ),
  );
}

const WHY: Record<string, string> = {
  trace: "exact: the call carries the trace id or request id of this request",
  serial: "exact: serial mode, and no other request was running",
  transaction:
    "probable: earlier queries of the same transaction were matched to this request",
  window: "probable: the call started while this request was running",
  "after-response":
    "probable: the call started just after the response of this request",
};

function reason(event: CaptureEvent): string {
  if (event.via === null)
    return "No request was running when this call started.";
  const others =
    event.candidates > 1 ? ` (${event.candidates} requests were possible)` : "";
  return `Matched as ${WHY[event.via]}${others}.`;
}

/** One row of the waterfall. It stands for one call, or for all calls of a repeated shape. */
function callRow(
  events: CaptureEvent[],
  from: number,
  total: number,
  redraw: () => void,
): HTMLElement {
  const first = events[0] as CaptureEvent;
  const many = events.length > 1;
  const exact = events.every((event) => event.confidence === "exact");
  const isOpen = open.has(first.id);
  const time = events.reduce((sum, event) => sum + (event.duration ?? 0), 0);
  const running = events.some((event) => event.duration === null);
  const toggle = () => {
    if (!open.delete(first.id)) open.add(first.id);
    redraw();
  };
  const lane = h("span", { class: "lane", "aria-hidden": "true" });
  for (const event of events) {
    const kind = event.error
      ? "error"
      : event.confidence === "exact"
        ? ""
        : "probable";
    const block = h("i", { class: kind });
    const size = event.duration ?? Math.max(0, total - (event.start - from));
    block.style.setProperty(
      "--from",
      `${Math.min(99, ((event.start - from) / total) * 100)}%`,
    );
    block.style.setProperty(
      "--size",
      `${Math.min(100, (size / total) * 100)}%`,
    );
    lane.append(block);
  }
  return h(
    "li",
    { "data-source": first.source },
    h(
      "button",
      {
        type: "button",
        class: "call",
        click: toggle,
        "aria-expanded": String(isOpen),
        "data-call": first.id,
      },
      h(
        "span",
        { class: "text" },
        h("span", { class: "count" }, `${LABELS[first.source]} `),
        many && h("span", { class: "flag" }, `${events.length}x `),
        first.fault && h("span", { class: "flag" }, `[${first.fault}] `),
        many ? first.shape : first.text.replace(/\s+/g, " "),
      ),
      h("span", { class: "time" }, running ? "running" : ms(time)),
      lane,
      first.confidence &&
        h(
          "span",
          { class: `tag ${exact ? "exact" : ""}` },
          exact ? "exact" : "probable",
        ),
    ),
    isOpen && callDetails(first, many ? events.length : 1),
  );
}

function callDetails(event: CaptureEvent, count: number): HTMLElement {
  const facts = [
    event.rows !== undefined && plural(event.rows, "row"),
    event.bytes !== undefined && plural(event.bytes, "byte"),
    event.result !== undefined && `result ${event.result}`,
  ].filter(Boolean);
  return h(
    "div",
    { class: "more" },
    count > 1 && h("p", { class: "muted" }, `First of ${count} calls:`),
    h("pre", {}, event.text),
    event.params &&
      h(
        "div",
        { class: "values" },
        "Values",
        ...event.params.map((value) => h("code", {}, value)),
      ),
    event.error && h("p", { class: "bad" }, event.error),
    event.fault &&
      h("p", { class: "flag" }, `Changed by a fault rule: ${event.fault}`),
    facts.length > 0 && h("p", { class: "muted" }, facts.join(", ")),
    h("p", { class: "muted" }, reason(event)),
  );
}

function waterfall(
  events: CaptureEvent[],
  groups: Group[],
  from: number,
  end: number,
): HTMLElement {
  const list = h("ol", { class: "falls" });
  const total = Math.max(1, end - from);
  const redraw = () => {
    const focused = (document.activeElement as HTMLElement | null)?.dataset
      .call;
    const repeated = new Map<number, Group>();
    if (grouped) {
      for (const group of groups.filter((group) => group.repeated)) {
        for (const id of group.eventIds) repeated.set(id, group);
      }
    }
    const rows: CaptureEvent[][] = [];
    for (const event of events) {
      const group = repeated.get(event.id);
      if (!group) rows.push([event]);
      else if (group.eventIds[0] === event.id) {
        rows.push(events.filter((other) => group.eventIds.includes(other.id)));
      }
    }
    list.replaceChildren(
      ...rows.map((row) => callRow(row, from, total, redraw)),
    );
    if (focused)
      list.querySelector<HTMLElement>(`[data-call="${focused}"]`)?.focus();
  };
  redraw();
  return list;
}

function compareControls(summary: RequestSummary): HTMLElement {
  const others = (state?.requests ?? []).filter(
    (other) => other.id !== summary.id,
  );
  const same = others.filter((other) => pathOf(other) === pathOf(summary));
  const previous = same.filter((other) => other.id < summary.id).at(-1);
  const compare = (id: number) => {
    location.hash = `diff/${Math.min(id, summary.id)}/${Math.max(id, summary.id)}`;
  };
  const option = (other: RequestSummary) =>
    h(
      "option",
      { value: other.id },
      `#${other.id} ${other.method} ${other.url}`,
    );
  const rest = others.filter((other) => !same.includes(other));
  const group = (label: string, list: RequestSummary[]) =>
    list.length > 0 &&
    h("optgroup", { label }, ...list.toReversed().map(option));
  const pick = h(
    "select",
    {
      "aria-label": "Compare with another request",
      change: (event) =>
        compare(Number((event.target as HTMLSelectElement).value)),
    },
    h("option", { value: "" }, "Compare with..."),
    group("Same request", same),
    group("Other requests", rest),
  );
  return h(
    "div",
    { class: "bar" },
    previous &&
      h(
        "button",
        { type: "button", class: "primary", click: () => compare(previous.id) },
        `Compare with previous run (#${previous.id})`,
      ),
    others.length > 0 && pick,
  );
}

function requestPage(detail: RequestDetail): HTMLElement[] {
  const { summary, events, groups } = detail;
  const repeated = groups.filter((group) => group.repeated);
  const ends = events.map((event) => event.start + (event.duration ?? 0));
  const end = Math.max(detail.start + (detail.duration ?? 0), ...ends);
  const page: (HTMLElement | null | false)[] = [
    h("h2", {}, statusText(summary), ` ${summary.method} ${summary.url}`),
    h(
      "div",
      { class: "facts" },
      h("span", {}, h("b", {}, ms(summary.duration)), " total"),
      h("span", {}, h("b", {}, ms(summary.callTime)), " in calls"),
      summary.queued >= 1 &&
        h(
          "span",
          {},
          h("b", {}, ms(summary.queued)),
          " queued before it started",
        ),
      ...counts(summary),
      h("span", {}, new Date(summary.startedAt).toLocaleTimeString()),
    ),
    summary.error ? h("p", { class: "bad" }, summary.error) : null,
    compareControls(summary),
    matching(summary),
  ];
  if (repeated.length > 0) {
    page.push(h("h3", {}, "Repeated calls (N+1)"));
    for (const group of repeated) {
      const values =
        group.distinct === 1
          ? "with the same values every time"
          : `with ${group.distinct} different values`;
      page.push(
        h(
          "div",
          { class: "repeat", "data-source": group.source },
          h("span", { class: "flag" }, `${group.count} times`),
          ` ${values}, ${ms(group.time)} in total`,
          h("code", {}, group.shape),
        ),
      );
    }
  }
  if (events.length === 0) {
    page.push(
      h("h3", {}, "Waterfall"),
      h("p", { class: "muted" }, "This request made no calls."),
    );
  } else {
    const toggle = (event: Event) => {
      grouped = (event.target as HTMLInputElement).checked;
      drawDetailAgain();
    };
    page.push(
      h("h3", {}, "Waterfall"),
      repeated.length > 0 &&
        h(
          "label",
          { class: "switch" },
          h("input", {
            type: "checkbox",
            role: "switch",
            change: toggle,
            checked: grouped,
          }),
          "Put repeated calls on one line",
        ),
      waterfall(events, groups, detail.start, end),
    );
  }
  if (detail.dropped > 0) {
    page.push(
      h("p", { class: "warn" }, `${detail.dropped} more calls were not kept.`),
    );
  }
  return page.filter((element) => element instanceof HTMLElement);
}

const VERDICT = {
  added: "added",
  removed: "gone",
  changed: "changed",
  same: "same",
} as const;
const TONE = {
  added: "bad",
  removed: "good",
  changed: "warn",
  same: "muted",
} as const;

function diffPage(diff: RequestDiff): HTMLElement[] {
  const { a, b, rows } = diff;
  const side = (label: string, request: RequestSummary) =>
    h(
      "tr",
      {},
      h("th", { scope: "row" }, label),
      h(
        "td",
        {},
        h("a", { href: `#request/${request.id}` }, `#${request.id}`),
        " ",
        statusText(request),
      ),
      h("td", {}, h("code", {}, `${request.method} ${request.url}`)),
      h("td", { class: "number" }, ms(request.duration)),
      h(
        "td",
        { class: "number" },
        String(
          rows.reduce(
            (sum, row) => sum + row[label === "A" ? "countA" : "countB"],
            0,
          ),
        ),
      ),
    );
  const heads = (...names: string[]) =>
    h(
      "tr",
      {},
      ...names.map((name) =>
        h(
          "th",
          {
            scope: "col",
            class: /^(?:A|B|Time|Calls)/.test(name) ? "number" : "",
          },
          name,
        ),
      ),
    );
  const page = [
    h("h2", {}, "Compare two requests"),
    h(
      "div",
      { class: "scroll" },
      h(
        "table",
        {},
        h("thead", {}, heads("", "Request", "URL", "Time", "Calls")),
        h("tbody", {}, side("A", a), side("B", b)),
      ),
    ),
  ];
  if (!diff.sameRequest) {
    page.push(
      h(
        "p",
        { class: "warn" },
        "The method or the path differ, so these are not two runs of the same request.",
      ),
    );
  }
  if (a.probable + b.probable > 0) {
    page.push(
      h(
        "div",
        { class: "notice" },
        "Some calls are matched by time only. Compare runs made in serial mode for an exact result.",
      ),
    );
  }
  page.push(
    h(
      "h3",
      {},
      diff.sameCalls ? "Both made the same calls" : "What changed from A to B",
    ),
  );
  page.push(
    h(
      "div",
      { class: "scroll" },
      h(
        "table",
        {},
        h(
          "thead",
          {},
          heads("", "Call", "A calls", "B calls", "A time", "B time"),
        ),
        h(
          "tbody",
          {},
          ...rows.map((row) =>
            h(
              "tr",
              { "data-source": row.source },
              h("td", { class: TONE[row.status] }, VERDICT[row.status]),
              h(
                "td",
                {},
                h("span", { class: "count" }, `${LABELS[row.source]} `),
                h("code", {}, row.shape),
              ),
              h("td", { class: "number" }, String(row.countA)),
              h("td", { class: "number" }, String(row.countB)),
              h(
                "td",
                { class: "number" },
                row.countA > 0 ? ms(row.timeA) : "-",
              ),
              h(
                "td",
                { class: "number" },
                row.countB > 0 ? ms(row.timeB) : "-",
              ),
            ),
          ),
        ),
      ),
    ),
  );
  return page;
}

function unattributedPage(events: CaptureEvent[]): HTMLElement[] {
  const from = events[0]?.start ?? 0;
  const end = Math.max(
    ...events.map((event) => event.start + (event.duration ?? 0)),
    from,
  );
  return [
    h("h2", {}, "Calls outside any request"),
    h(
      "p",
      { class: "muted" },
      "These started when no request was running: start-up work, connection set-up or background jobs.",
    ),
    h("h3", {}, "Waterfall"),
    waterfall(events, [], from, end),
  ];
}

function emptyPage(): HTMLElement[] {
  const waiting = (state?.requests.length ?? 0) === 0;
  return [
    h(
      "div",
      { class: "empty" },
      h("h2", {}, waiting ? "Waiting for the first request" : "Pick a request"),
      waiting
        ? h(
            "p",
            {},
            "Open ",
            h(
              "a",
              { href: state?.appUrl ?? "", target: "_blank", rel: "noopener" },
              state?.appUrl ?? "",
            ),
            " and use your app. Requests sent straight to the app's own port are not seen.",
          )
        : h("p", {}, "Choose one on the left to see the calls it made."),
    ),
  ];
}

async function drawDetail(): Promise<void> {
  const current = ++drawing;
  let data: unknown = null;
  let build: () => HTMLElement[];
  try {
    if (view.name === "request") {
      const detail = await call<RequestDetail>(`requests/${view.id}`);
      data = [detail, state?.serial, state?.requests.length];
      build = () => requestPage(detail);
    } else if (view.name === "diff") {
      const diff = await call<RequestDiff>(`diff?a=${view.a}&b=${view.b}`);
      data = diff;
      build = () => diffPage(diff);
    } else if (view.name === "unattributed") {
      const events = await call<CaptureEvent[]>("unattributed");
      data = events;
      build = () => unattributedPage(events);
    } else {
      data = state?.requests.length === 0;
      build = emptyPage;
    }
  } catch (error) {
    data = (error as Error).message;
    build = () => [h("p", { class: "empty" }, (error as Error).message)];
  }
  if (current !== drawing) return;
  // Drawing the same page again would throw away the selection and an open menu.
  const key = JSON.stringify([view, grouped, data]);
  if (key === lastDetail) return;
  lastDetail = key;
  byId("detail").replaceChildren(...build());
}

function drawDetailAgain(): void {
  void drawDetail();
}

function show(next: SessionState): void {
  state = next;
  drawChrome(next);
  drawList(next);
  void drawDetail();
}

const refresh = async () => show(await call<SessionState>("state"));

/** Shows the state a change returns; a failed one leaves the page as it was. */
async function act(change: Promise<SessionState>): Promise<void> {
  try {
    show(await change);
  } catch (error) {
    console.error(error);
    await refresh();
  }
}

function start(): void {
  addEventListener("hashchange", () => {
    view = readView();
    if (state) drawList(state);
    void drawDetail().then(() => {
      byId("detail").scrollTop = 0;
    });
  });
  byId("filter").addEventListener("input", () => state && drawList(state));
  byId("unattributed").addEventListener("click", () => {
    location.hash = "unattributed";
  });
  byId("serial").addEventListener("change", (event) => {
    const enabled = (event.target as HTMLInputElement).checked;
    void act(call<SessionState>("serial", "POST", { enabled }));
  });
  byId("clear").addEventListener("click", () => {
    location.hash = "";
    void act(call<SessionState>("clear", "POST", {}));
  });
  byId("faults-toggle").addEventListener("click", (event) => {
    const panel = byId("faults");
    panel.hidden = !panel.hidden;
    (event.currentTarget as HTMLElement).setAttribute(
      "aria-expanded",
      String(!panel.hidden),
    );
  });

  const form = byId<HTMLFormElement>("fault-form");
  const field = <T extends HTMLElement>(name: string) =>
    form.elements.namedItem(name) as unknown as T;
  const action = field<HTMLSelectElement>("action");
  const milliseconds = field<HTMLInputElement>("ms");
  const match = field<HTMLInputElement>("match");
  action.addEventListener("change", () => {
    byId("ms-field").hidden = action.value === "fail";
    milliseconds.disabled = action.value === "fail";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = byId("fault-error");
    message.textContent = "";
    try {
      const rule = {
        action: action.value,
        ms: Number(milliseconds.value),
        match: match.value,
      };
      show(await call<SessionState>("faults", "POST", rule));
      match.value = "";
    } catch (error) {
      message.textContent = (error as Error).message;
    }
  });

  const stream = new EventSource("api/stream");
  stream.addEventListener("message", () => {
    byId("offline").hidden = true;
    void refresh();
  });
  stream.addEventListener("error", () => {
    byId("offline").hidden = false;
  });
}

start();
