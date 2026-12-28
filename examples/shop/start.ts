// Runs the shop behind queryfall. Without DATABASE_URL and REDIS_URL it uses the in-repo fake
// servers, so it works on a machine that has neither database. Extra arguments go to queryfall.
// EXAMPLE_PYTHON, the path of a Python interpreter, selects the Python version of the shop.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { listen } from "../../src/net.ts";
import { createFakeRedis } from "../../test/fakes/redis.ts";
import { createShopDatabase } from "./database.ts";

const rates = createServer((_req, res) => {
  setTimeout(() => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end('{"rate":1.09}');
  }, 35);
});

const env: NodeJS.ProcessEnv = {
  ...process.env,
  RATES_URL: `http://127.0.0.1:${await listen(rates, 0)}`,
};
env.DATABASE_URL ??= `postgres://shop:secret@127.0.0.1:${await listen(createShopDatabase(4), 0)}/shop`;
env.REDIS_URL ??= `redis://127.0.0.1:${await listen(createFakeRedis({ delay: 1 }), 0)}`;

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const python = process.env.EXAMPLE_PYTHON;
const app = python
  ? [python, file("../python/app.py")]
  : [process.execPath, file("./app.js")];
const child = spawn(
  process.execPath,
  [file("../../src/cli.ts"), "run", ...process.argv.slice(2), "--", ...app],
  { env, stdio: "inherit" },
);
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 1));
