/**
 * The signature drawing: twelve calls of three overlapping requests, put into rows by each of the
 * three ways of matching. Units are percent of the track.
 */
const REQUESTS = [
  { name: "GET /orders", start: 4, length: 36, serial: 1, calls: [3, 11, 19, 27] },
  { name: "GET /cart", start: 14, length: 32, serial: 38, calls: [3, 10, 17, 24] },
  { name: "GET /search", start: 24, length: 32, serial: 71, calls: [4, 12, 18, 24] },
];
/** "request.call" -> the row that matching by time picks by mistake. */
const MISTAKES = { "0.2": 1, "1.1": 0, "1.3": 2, "2.1": 1 };
const CALL_LENGTH = 4;
const TEXT = {
  time: "Probable. Three requests overlap, so four of these twelve calls land in the wrong row.",
  trace: "Exact. Each statement carries the id of its request, so overlap does not matter.",
  serial: "Exact. The second and third request wait for their turn, so only one can be the cause.",
};

export function startSim(calm) {
  const root = document.querySelector("#sim");
  const track = root.querySelector(".track");
  const text = root.querySelector("#sim-text");
  const buttons = [...root.querySelectorAll("[data-mode]")];

  const add = (className, owner) => {
    const element = document.createElement("i");
    element.className = `${className} c${owner}`;
    track.append(element);
    return element;
  };
  const place = (element, x, row, length) => {
    element.style.setProperty("--x", x);
    element.style.setProperty("--row", row);
    element.style.setProperty("--length", length);
  };
  const spans = REQUESTS.map((request, row) => {
    const span = add("span", row);
    const label = document.createElement("b");
    label.textContent = request.name;
    span.append(label);
    return span;
  });
  const calls = REQUESTS.flatMap((request, row) =>
    request.calls.map((offset, index) => ({ row, offset, key: `${row}.${index}`, element: add("call", row) })),
  );

  const show = (mode) => {
    const start = (row) => (mode === "serial" ? REQUESTS[row].serial : REQUESTS[row].start) * 0.96;
    REQUESTS.forEach((request, row) => place(spans[row], start(row), row, request.length * 0.92));
    for (const { row, offset, key, element } of calls) {
      const target = mode === "time" ? (MISTAKES[key] ?? row) : row;
      place(element, start(row) + offset, target, CALL_LENGTH);
      element.classList.toggle("wrong", target !== row);
    }
    root.classList.toggle("guess", mode === "time");
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    text.textContent = TEXT[mode];
  };

  let timer = 0;
  const stop = () => clearInterval(timer);
  for (const button of buttons) {
    button.addEventListener("click", () => {
      stop();
      show(button.dataset.mode);
    });
  }
  root.hidden = false;
  show("time");

  // Goes through the modes once when it comes into view, until somebody picks one.
  new IntersectionObserver((entries, observer) => {
    if (!entries[0].isIntersecting) return;
    observer.disconnect();
    if (calm.matches) return;
    const order = ["trace", "serial", "time"];
    timer = setInterval(() => {
      show(order.shift());
      if (order.length === 0) stop();
    }, 3200);
  }, { threshold: 0.6 }).observe(root);
}
