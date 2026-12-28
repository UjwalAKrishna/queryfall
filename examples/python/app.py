"""The shop of examples/shop in Python: psycopg, redis-py and the standard library.

No queryfall code in here. It reads PORT, DATABASE_URL and REDIS_URL like any other app.
"""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen

import psycopg
import redis
from psycopg.rows import dict_row

DATABASE_URL = os.environ["DATABASE_URL"]
RATES_URL = os.environ.get("RATES_URL")
cache = redis.Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)


def connect():
    return psycopg.connect(DATABASE_URL, autocommit=True, row_factory=dict_row)


def set_up():
    with connect() as db:
        db.execute("CREATE TABLE IF NOT EXISTS customers (id int PRIMARY KEY, name text NOT NULL)")
        db.execute(
            "CREATE TABLE IF NOT EXISTS orders (id int PRIMARY KEY, customer_id int NOT NULL, total int NOT NULL)"
        )
        db.execute(
            "INSERT INTO customers SELECT n, 'Customer ' || n FROM generate_series(1, 12) n ON CONFLICT DO NOTHING"
        )
        db.execute(
            "INSERT INTO orders SELECT n, n, n * 10 FROM generate_series(1, 12) n ON CONFLICT DO NOTHING"
        )


def exchange_rate():
    cached = cache.get("rate:eur")
    if cached:
        return float(cached)
    if not RATES_URL:
        return 1.0
    with urlopen(f"{RATES_URL}/rates/eur") as response:
        rate = json.load(response)["rate"]
    cache.set("rate:eur", str(rate), ex=60)
    return rate


def orders_slow(db):
    """The N+1: one query for the orders, then one more per order."""
    orders = db.execute("SELECT id, customer_id, total FROM orders ORDER BY id LIMIT 12").fetchall()
    for order in orders:
        customer = db.execute(
            "SELECT name FROM customers WHERE id = %s", (int(order["customer_id"]),)
        ).fetchone()
        order["customer"] = customer["name"]
    return orders


def orders_fast(db):
    return db.execute(
        "SELECT o.id, o.total, c.name AS customer FROM orders o "
        "JOIN customers c ON c.id = o.customer_id ORDER BY o.id LIMIT 12"
    ).fetchall()


class Shop(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query, keep_blank_values=True)
        if url.path == "/orders":
            rate = exchange_rate()
            with connect() as db:
                orders = orders_fast(db) if "join" in query else orders_slow(db)
            self.reply(200, {"rate": rate, "orders": orders})
        elif url.path == "/traced":
            # Puts the trace id of the request into the SQL, the way sqlcommenter libraries do.
            trace = self.headers.get("traceparent", "")
            with connect() as db:
                row = db.execute(
                    f"SELECT name FROM customers WHERE id = %s /*traceparent='{trace}'*/",
                    (int(query.get("id", ["1"])[0]),),
                ).fetchone()
            self.reply(200, row or {})
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/checkout":
            self.reply(404, {"error": "not found"})
            return
        try:
            with connect() as db, db.transaction():
                db.execute("UPDATE orders SET total = total + %s WHERE id = %s", (5, 1))
                db.execute("SELECT total FROM orders WHERE id = %s", (1,))
        except psycopg.Error as error:
            self.reply(500, {"error": str(error)})
            return
        cache.incr("checkouts")
        self.reply(200, {"ok": True})

    def reply(self, status, body):
        data = (json.dumps(body) + "\n").encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format, *args):
        """queryfall prints a line per request already."""


if __name__ == "__main__":
    set_up()
    port = int(os.environ.get("PORT", "3000"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Shop)
    print(f"shop listening on {port}", flush=True)
    server.serve_forever()
