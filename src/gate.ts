/** How long a request may hold up the ones behind it before the next one is let through anyway. */
export const GATE_TIMEOUT_MS = 10_000;

export interface Pass {
  /** False when the request was let through while another one was running. */
  exclusive: boolean;
  release: () => void;
}

interface Entry {
  traceId: string;
}

interface Waiter extends Entry {
  admit: (exclusive: boolean) => void;
}

/** Lets one request through at a time while serial mode is on. */
export class SerialGate {
  #enabled: boolean;
  readonly #timeout: number;
  #holder: Entry | null = null;
  #holderTimer: NodeJS.Timeout | undefined;
  #waiting: Waiter[] = [];

  constructor(enabled: boolean, timeout = GATE_TIMEOUT_MS) {
    this.#enabled = enabled;
    this.#timeout = timeout;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  set enabled(value: boolean) {
    this.#enabled = value;
    if (!value)
      for (const waiter of this.#waiting.splice(0)) waiter.admit(false);
  }

  /**
   * Waits for a turn. A request that carries the trace id of the running request was made by it,
   * so making it wait would be a deadlock.
   */
  acquire(traceId: string, signal?: AbortSignal): Promise<Pass> {
    const entry: Entry = { traceId };
    const pass = (exclusive: boolean): Pass => ({
      exclusive,
      release: () => {
        if (this.#holder === entry) this.#next(true);
      },
    });
    if (!this.#enabled) return Promise.resolve(pass(false));
    if (this.#holder === null) {
      this.#hold(entry);
      return Promise.resolve(pass(true));
    }
    if (traceId === this.#holder.traceId) return Promise.resolve(pass(false));
    return new Promise((resolve) => {
      const giveUp = () => {
        this.#waiting = this.#waiting.filter((waiter) => waiter !== entry);
        resolve(pass(false));
      };
      signal?.addEventListener("abort", giveUp, { once: true });
      const admit = (exclusive: boolean) => {
        signal?.removeEventListener("abort", giveUp);
        resolve(pass(exclusive));
      };
      this.#waiting.push(Object.assign(entry, { admit }));
    });
  }

  #hold(entry: Entry): void {
    this.#holder = entry;
    this.#holderTimer = setTimeout(() => this.#next(false), this.#timeout);
  }

  #next(exclusive: boolean): void {
    clearTimeout(this.#holderTimer);
    this.#holder = null;
    const waiter = this.#waiting.shift();
    if (!waiter) return;
    this.#hold(waiter);
    waiter.admit(exclusive);
  }
}
