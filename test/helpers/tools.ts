import type { Server } from "node:net";
import type { TestContext } from "node:test";
import { listen, track } from "../../src/net.ts";

/** Listens on a free port and closes the server when the test ends. */
export async function serve(t: TestContext, server: Server): Promise<number> {
  const close = track(server);
  t.after(close);
  return listen(server, 0);
}

export async function until(
  check: () => boolean,
  what = "condition",
  limit = 5_000,
): Promise<void> {
  const deadline = Date.now() + limit;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
