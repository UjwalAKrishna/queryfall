// A small shop that makes the mistakes queryfall is meant to show. No queryfall code in here.
import http from "node:http";
import { Redis } from "ioredis";
import pg from "pg";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const redis = new Redis(process.env.REDIS_URL);
const RATES_URL = process.env.RATES_URL;

async function setUp() {
  await db.query(
    `CREATE TABLE IF NOT EXISTS customers (id int PRIMARY KEY, name text NOT NULL)`,
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS orders (id int PRIMARY KEY, customer_id int NOT NULL, total int NOT NULL)`,
  );
  await db.query(
    `INSERT INTO customers SELECT n, 'Customer ' || n FROM generate_series(1, 12) n ON CONFLICT DO NOTHING`,
  );
  await db.query(
    `INSERT INTO orders SELECT n, n, n * 10 FROM generate_series(1, 12) n ON CONFLICT DO NOTHING`,
  );
}

async function exchangeRate() {
  const cached = await redis.get("rate:eur");
  if (cached) return Number(cached);
  const response = await fetch(`${RATES_URL}/rates/eur`);
  const { rate } = await response.json();
  await redis.set("rate:eur", String(rate), "EX", 60);
  return rate;
}

/** The N+1: one query for the orders, then one more per order. */
async function ordersSlow() {
  const { rows } = await db.query(
    "SELECT id, customer_id, total FROM orders ORDER BY id LIMIT 12",
  );
  for (const order of rows) {
    const customer = await db.query(
      "SELECT name FROM customers WHERE id = $1",
      [order.customer_id],
    );
    order.customer = customer.rows[0].name;
  }
  return rows;
}

async function ordersFast() {
  const { rows } = await db.query(
    "SELECT o.id, o.total, c.name AS customer FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id LIMIT 12",
  );
  return rows;
}

const routes = {
  "GET /orders": async (url) => {
    const rate = await exchangeRate();
    const orders = url.searchParams.has("join")
      ? await ordersFast()
      : await ordersSlow();
    return { rate, orders };
  },
  "GET /customers": async () => {
    const { rows } = await db.query(
      "SELECT id, name FROM customers ORDER BY id",
    );
    return { customers: rows };
  },
  // Puts the trace id of the request into the SQL, the way sqlcommenter libraries do.
  "GET /traced": async (url, request) => {
    const id = Number(url.searchParams.get("id") ?? 1);
    const { rows } = await db.query(
      `SELECT name FROM customers WHERE id = $1 /*traceparent='${request.headers.traceparent}'*/`,
      [id],
    );
    return rows[0] ?? {};
  },
  "POST /checkout": async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE orders SET total = total + $1 WHERE id = $2",
        [5, 1],
      );
      await client.query("SELECT total FROM orders WHERE id = $1", [1]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await redis.incr("checkouts");
    return { ok: true };
  },
};

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  const route = routes[`${request.method} ${url.pathname}`];
  let status = route ? 200 : 404;
  let body = { error: "not found" };
  try {
    if (route) body = await route(url, request);
  } catch (error) {
    status = 500;
    body = { error: error.message };
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(`${JSON.stringify(body)}\n`);
});

await setUp();
server.listen(Number(process.env.PORT ?? 3000), () => {
  console.log(`shop listening on ${process.env.PORT ?? 3000}`);
});
