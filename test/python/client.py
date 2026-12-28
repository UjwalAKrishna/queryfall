"""Runs the same steps with one client library and prints what it got back as JSON.

Usage: python client.py <psycopg|psycopg2|pg8000|asyncpg|redis|redis-resp2|redis-asyncio>
"""

import asyncio
import datetime
import decimal
import io
import json
import os
import sys
import uuid
from urllib.parse import urlsplit

DATE = datetime.date(2026, 1, 2)
MOMENT = datetime.datetime(2026, 1, 2, 3, 4, 5, 60)
AMOUNT = decimal.Decimal("-12345.0670")
ID = uuid.UUID("00000000-0000-4000-8000-000000000005")
URL = os.environ["DATABASE_URL"]
CACHE = os.environ["REDIS_URL"]


def dbapi(connection, copy=None):
    """The steps for the libraries that follow Python's DB-API."""
    cursor = connection.cursor()
    seen = {}

    def query(sql, values=None):
        cursor.execute(sql, values) if values else cursor.execute(sql)
        return cursor.fetchall()[0][0] if cursor.description else cursor.rowcount

    def failing(sql, values):
        try:
            query(sql, values)
        except Exception as error:
            connection.rollback()
            return str(error)
        return "no error"

    seen["plain"] = query("SELECT 'a' AS value")
    # More often than psycopg needs to switch to a prepared statement.
    seen["repeated"] = [query("SELECT %s AS value", (n,)) for n in range(1, 9)]
    seen["updated"] = query("UPDATE t SET a = %s", (5,))
    connection.commit()
    query("SELECT value FROM typed WHERE a = %s AND b = %s AND c = %s AND d = %s", (DATE, MOMENT, AMOUNT, ID))
    connection.commit()
    seen["missing"] = failing("SELECT * FROM missing WHERE id = %s", (1,))
    seen["injected"] = failing("SELECT value FROM broken WHERE id = %s", (1,))
    if copy:
        seen["copied"] = copy(cursor)
        connection.commit()
    seen["after"] = query("SELECT 'a' AS value")
    connection.commit()
    connection.close()
    return seen


def run_psycopg():
    import psycopg

    def copy(cursor):
        with cursor.copy("COPY t FROM STDIN") as rows:
            rows.write("1\n2\n")
        return cursor.rowcount

    seen = dbapi(psycopg.connect(URL), copy)
    with psycopg.connect(URL, autocommit=True) as connection:
        with connection.pipeline():
            cursors = [connection.execute("SELECT %s AS value", (n,)) for n in (21, 22, 23)]
            seen["pipeline"] = [cursor.fetchone()[0] for cursor in cursors]
    return seen


def run_psycopg2():
    import psycopg2
    import psycopg2.extras

    psycopg2.extras.register_uuid()

    def copy(cursor):
        cursor.copy_expert("COPY t FROM STDIN", io.StringIO("1\n2\n"))
        return cursor.rowcount

    return dbapi(psycopg2.connect(URL), copy)


def run_pg8000():
    import pg8000.dbapi

    url = urlsplit(URL)

    def copy(cursor):
        cursor.execute("COPY t FROM STDIN", stream=io.BytesIO(b"1\n2\n"))
        return cursor.rowcount

    return dbapi(
        pg8000.dbapi.connect(
            user=url.username, password=url.password, host=url.hostname, port=url.port, database=url.path[1:]
        ),
        copy,
    )


async def run_asyncpg():
    import asyncpg

    async def failing(awaitable):
        try:
            await awaitable
        except asyncpg.PostgresError as error:
            return str(error)
        return "no error"

    seen = {}
    async with asyncpg.create_pool(URL, min_size=1, max_size=1) as pool:
        seen["plain"] = await pool.fetchval("SELECT 'a' AS value")
        seen["repeated"] = [await pool.fetchval("SELECT $1 AS value", n) for n in range(1, 9)]
        async with pool.acquire() as connection, connection.transaction():
            seen["updated"] = int((await connection.execute("UPDATE t SET a = $1", 5)).split()[-1])
        seen["missing"] = await failing(pool.fetch("SELECT * FROM missing WHERE id = $1", 1))
        seen["injected"] = await failing(pool.fetch("SELECT value FROM broken WHERE id = $1", 1))
        await pool.executemany("INSERT INTO t VALUES ($1)", [(n,) for n in (31, 32, 33)])
        seen["after"] = await pool.fetchval("SELECT 'a' AS value")
    return seen


def run_redis(**options):
    import redis

    client = redis.Redis.from_url(CACHE, decode_responses=True, **options)
    seen = {"set": client.set("a", "hello wörld"), "get": client.get("a"), "none": client.get("nope")}
    client.set("n", 1)
    for transaction in (True, False):
        pipeline = client.pipeline(transaction=transaction)
        seen[f"pipeline {transaction}"] = pipeline.incr("n").get("n").mget("a", "nope").execute()
    for name, call in {"wrong": lambda: client.incr("a"), "injected": lambda: client.get("broken")}.items():
        try:
            call()
            seen[name] = "no error"
        except redis.ResponseError as error:
            seen[name] = str(error)
    subscriber = client.pubsub(ignore_subscribe_messages=True)
    subscriber.subscribe("news")
    subscriber.get_message(timeout=5)
    client.publish("news", "hi")
    seen["message"] = (subscriber.get_message(timeout=5) or {}).get("data")
    subscriber.close()
    seen["after"] = client.get("a")
    client.close()
    return seen


async def run_redis_asyncio():
    import redis.asyncio

    client = redis.asyncio.Redis.from_url(CACHE, decode_responses=True)
    seen = {"set": await client.set("n", 1)}
    seen["parallel"] = sorted(await asyncio.gather(*(client.incr("n") for _ in range(6))))
    async with client.pipeline(transaction=True) as pipeline:
        seen["pipeline"] = await pipeline.incr("n").get("n").execute()
    await client.aclose()
    return seen


CLIENTS = {
    "psycopg": run_psycopg,
    "psycopg2": run_psycopg2,
    "pg8000": run_pg8000,
    "asyncpg": lambda: asyncio.run(run_asyncpg()),
    "redis": run_redis,
    "redis-resp2": lambda: run_redis(protocol=2),
    "redis-asyncio": lambda: asyncio.run(run_redis_asyncio()),
}

print(json.dumps(CLIENTS[sys.argv[1]]()))
