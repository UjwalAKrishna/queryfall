import type { FaultRule } from "./types.ts";

interface CompiledRule {
  rule: FaultRule;
  test: (text: string) => boolean;
}

export const MAX_DELAY_MS = 600_000;

export interface Fault {
  delay: number;
  fail: boolean;
  /** Shown next to the call in the report. */
  label: string;
}

/** Turns "/pattern/flags" into a regular expression and anything else into a case-insensitive search. */
export function compileMatch(match: string): (text: string) => boolean {
  const literal = /^\/(.+)\/([a-z]*)$/s.exec(match);
  if (literal) {
    const pattern = new RegExp(
      literal[1] as string,
      (literal[2] as string).replace(/[gy]/g, ""),
    );
    return (text) => pattern.test(text);
  }
  const needle = match.toLowerCase();
  return (text) => text.toLowerCase().includes(needle);
}

export class FaultRules {
  #rules: CompiledRule[] = [];
  #nextId = 1;

  /** Throws an Error with a readable message when the rule is not valid. */
  add(input: { action: string; ms?: number; match: string }): FaultRule {
    if (input.action !== "delay" && input.action !== "fail") {
      throw new Error('action must be "delay" or "fail"');
    }
    if (!input.match.trim()) throw new Error("the text to match is empty");
    const ms = input.action === "delay" ? (input.ms ?? Number.NaN) : 0;
    if (input.action === "delay" && !(ms >= 1 && ms <= MAX_DELAY_MS)) {
      throw new Error(`the delay must be between 1 and ${MAX_DELAY_MS} ms`);
    }
    const test = compileMatch(input.match);
    const rule: FaultRule = {
      id: this.#nextId++,
      action: input.action,
      ms,
      match: input.match,
      hits: 0,
    };
    this.#rules.push({ rule, test });
    return rule;
  }

  remove(id: number): boolean {
    const before = this.#rules.length;
    this.#rules = this.#rules.filter(({ rule }) => rule.id !== id);
    return this.#rules.length < before;
  }

  list(): FaultRule[] {
    return this.#rules.map(({ rule }) => ({ ...rule }));
  }

  /** Delays of all matching rules add up; one matching "fail" rule is enough to fail the call. */
  check(text: string): Fault | null {
    let delay = 0;
    let fail = false;
    const labels: string[] = [];
    for (const { rule, test } of this.#rules) {
      if (!test(text)) continue;
      rule.hits++;
      if (rule.action === "fail") {
        if (!fail) labels.push("failed");
        fail = true;
      } else {
        delay += rule.ms;
        labels.push(`delayed ${rule.ms} ms`);
      }
    }
    return labels.length > 0 ? { delay, fail, label: labels.join(", ") } : null;
  }
}
