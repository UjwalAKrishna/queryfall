<img src="assets/logo.svg" alt="" width="260">

# queryfall

A debug toolbar for any stack. See the Postgres queries, Redis commands and outbound calls that each HTTP request to your local app caused, without touching the app.

[![CI](https://img.shields.io/github/actions/workflow/status/UjwalAKrishna/queryfall/ci.yml?branch=main&label=CI)](https://github.com/UjwalAKrishna/queryfall/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/queryfall)](https://www.npmjs.com/package/queryfall)
[![licence: MIT](https://img.shields.io/badge/licence-MIT-green)](LICENSE)

```sh
npx queryfall run -- npm run dev
```

[![The queryfall inspector showing an N+1 and its waterfall](assets/demo.gif)](assets/demo.mp4)

queryfall starts your dev command with `DATABASE_URL`, `REDIS_URL` and `PORT` pointing at local proxies. It reads the wire protocols and not your code, so the language of the app does not matter as long as it reads those variables. It has been tested with [Node.js and Python clients](#what-has-been-tested). For local development only.

## Quick start

Needs Node.js 22 or later on your machine. Your app can be written in anything.

1. Put `npx queryfall run --` in front of the command you already use:

   ```sh
   npx queryfall run -- npm run dev
   npx queryfall run -- flask run --port 5000   # ignores PORT? add --app-port 5000 before the --
   ```

2. Use your app on <http://localhost:18300>.
3. Watch the requests on <http://localhost:18301>.

```text
queryfall 1.0.0
  open       http://localhost:18300  (your app gets PORT=21874)
  inspector  http://localhost:18301
  postgres   localhost:5432 (DATABASE_URL from .env)
  redis      localhost:6379 (REDIS_URL from .env)
  outbound   HTTP_PROXY and HTTPS_PROXY
  matching   by time, probable (exact with --serial or trace ids)
#1 200 GET /orders  317 ms  13 sql, 2 redis, 1 http  N+1: 12 repeated calls  16 probable
```

No app or database at hand? The repository has an example that brings fake ones:

```sh
git clone https://github.com/UjwalAKrishna/queryfall.git && cd queryfall
npm ci && npm run example
```

The same shop in Python (psycopg, redis-py and the standard library) is in [examples/python](examples/python/app.py). To run it in a virtual environment:

```sh
python -m venv .venv
.venv/bin/pip install -r examples/python/requirements.txt   # Windows: .venv\Scripts\pip
EXAMPLE_PYTHON=.venv/bin/python npm run example
```

Then open <http://localhost:18300/orders>, <http://localhost:18300/orders?join> and the inspector.

## What it does

- **Waterfall.** Every query, Redis command and outbound call of a request, with time, rows, values and errors.
- **N+1 grouping.** Statements that differ only in their values are the same shape. A shape that repeats five times or more in one request is flagged; change that with `--n1`.
- **Compare two runs.** Fix the query, load the page again, and see which calls are gone, new or repeated a different number of times.
- **Fault rules.** Add latency to the queries that match a text or regular expression, or make them fail, and see how the app copes.
- **Serial mode.** One request at a time, so that the matching is exact.

## How far to trust the matching

A database connection does not say which request it is working for. queryfall is outside your app, so it has to work that out, and it labels every call with how it did:

| Label | How | When it is right |
| :-- | :-- | :-- |
| exact, trace | The SQL has a comment with the `traceparent` or `x-request-id` of the request (or a plain HTTP call has it in a header) | Always, under any concurrency. An id shared by several requests does not count. |
| exact, serial | Serial mode was on and no other request was running | As long as your app has no background work. See below. |
| probable | The call started while the request was running, or up to 250 ms after its response | Right for one request at a time. **With many overlapping requests it is wrong more often than right.** |
| none | No request was running | Listed separately, as "calls outside any request" |

Two ways to get exact matches:

- **`--serial`**, or the switch in the inspector. Concurrent requests wait in a queue. A request that takes longer than 10 seconds lets the next one through, and from then on both are labelled probable. Event streams do not hold up the queue, but while one is open calls are probable.
- **Trace ids in SQL comments.** queryfall adds a `traceparent` and an `x-request-id` header to each request that has none. [sqlcommenter](https://google.github.io/sqlcommenter/) libraries can copy the first into each statement, or your own database helper can: `SELECT ... /*traceparent='00-4bf9...'*/`.

What serial mode cannot see: a job, a timer or another client of the same process that queries while a request is running is counted as part of it. So is work a request leaves behind that starts after the next request has begun.

The test suite checks this against known ground truth: 25 concurrent requests in serial mode and 40 with trace ids are all matched correctly, and in mixed traffic nothing labelled exact is wrong.

## Usage

```text
queryfall run [flags] -- <command> [args]
queryfall list [--json]
queryfall show <id> [--json]
queryfall diff <a> <b> [--json]
```

`list`, `show` and `diff` talk to a session that is running in another terminal.

| Flag for `run` | Meaning |
| :-- | :-- |
| `--port <n>` | Port to open in the browser (default 18300) |
| `--ui-port <n>` | Inspector port (default 18301; `list`, `show` and `diff` accept it too) |
| `--app-port <n>` | Port your app listens on, if it ignores `PORT` (default: a free port from 20000 to 23999) |
| `--serial` | Run one request at a time, so that matching is exact |
| `--delay <ms>:<match>` | Add latency to matching queries; repeatable |
| `--fail <match>` | Fail matching queries; repeatable |
| `--n1 <n>` | Repeats that count as an N+1 (default 5) |
| `--keep <n>` | Requests to keep in memory (default 500) |
| `--env-file <file>` | Where to look for URLs missing from the environment (default `.env`) |
| `--database-env <NAME>` | Variable with the Postgres URL (default `DATABASE_URL`) |
| `--redis-env <NAME>` | Variable with the Redis URL (default `REDIS_URL`) |
| `--no-outbound` | Do not set `HTTP_PROXY` and `HTTPS_PROXY` |
| `--no-params` | Do not keep bind values and literals |
| `--json` | Print one JSON object per finished request on stdout; your app's stdout moves to stderr |
| `--quiet` | Do not print a line per request |

`<match>` is plain text in any case, or `/regular expression/flags`. It is compared with the SQL text or with the Redis command, for example `GET user:1`.

```sh
queryfall run --serial --delay "800:FROM orders" -- npm run dev
queryfall run --fail "/^SET session:/" -- rails server
queryfall run --json -- npm start | jq 'select(.summary.repeated > 0) | .url'
queryfall diff 12 15
```

A failed query never reaches the server. queryfall sends a statement that must fail in its place, so an open transaction is aborted just as it would be after a real error.

### Exit codes

| Command | Code |
| :-- | :-- |
| `run` | The code of your command, or 128 + the signal number. 2 if queryfall could not start. |
| `list`, `show` | 0, or 2 on error |
| `diff` | 0 if both requests made the same calls, 1 if not, 2 on error |

### JSON

`run --json` and `show --json` print the same object: the request, `summary`, `events` and `groups`.

```json
{
  "id": 3, "method": "GET", "url": "/traced?id=3", "status": 200,
  "events": [
    {
      "source": "postgres",
      "text": "SELECT name FROM customers WHERE id = $1 /*traceparent='00-...'*/",
      "shape": "SELECT name FROM customers WHERE id = ?",
      "params": ["3"], "duration": 6.1, "rows": 1,
      "confidence": "exact", "via": "trace", "candidates": 1
    }
  ]
}
```

(Shortened.) Each response from the app also carries its id in an `x-queryfall-request` header.

## Limits

- **Development only.** Every statement goes through one Node process, and serial mode queues your traffic on purpose.
- **No TLS to the database or Redis.** URLs with `sslmode=require` or `rediss://` are left alone and not captured; the start-up lines say so. Clients that prefer TLS are told to go on without it.
- **Only URL variables are rewritten.** An app that is configured with `PGHOST`, a config file or a Unix socket bypasses the proxy.
- **The app's port is chosen before the app opens it.** queryfall picks one between 20000 and 23999 that is free on every local address, outside the range that systems hand out by themselves. If another program still takes it first and your command fails, queryfall says so; run it again.
- **Only requests to port 18300 are seen**, not those sent straight to the app's own port.
- **HTTPS calls stay encrypted.** You see host, time and size, not the path. Calls that share a connection are told apart by pauses, so quick successive ones can show up as one.
- **Outbound calls need a client that honours `HTTP_PROXY`.** Most HTTP libraries do. Node's own `fetch` does in recent releases of Node 22 and later; queryfall sets the switch (`NODE_USE_ENV_PROXY`) for it. If you already use a proxy, outbound capture stays off.
- **Redis connections used for pub/sub or `MONITOR`** are passed through but no longer recorded. Redis Cluster and Sentinel are not supported.
- No MySQL and no MongoDB. Request and response bodies are not recorded.

## Privacy

Everything stays in memory and is gone when the session ends. queryfall makes no network connections of its own. The proxies and the inspector listen on the loopback interface only, and the inspector refuses requests from other websites. Database passwords are never recorded. Bind values are, unless you pass `--no-params`. More in [SECURITY.md](SECURITY.md).

## What has been tested

| Client | Version | Server | Exercised |
| :-- | :-- | :-- | :-- |
| `pg`, `ioredis` (Node.js) | 8.23, 6.2 | PostgreSQL 14 and 18, Redis 6 and 8, in CI; fake servers on Linux, macOS and Windows with Node.js 22, 24 and 26 | Statements with values, prepared statements, transactions, `COPY`, pipelines, pub/sub, errors, fault rules |
| `psycopg` (Python) | 3.3.11 | Fake server | Binary values, automatic prepared statements, pipeline mode, `COPY`, transactions, errors, fault rules |
| `psycopg2` | 2.9.13 | Fake server | The same without prepared statements and pipelines, which it does not have |
| `pg8000` | 1.31.8 | Fake server | Statements with values, `COPY`, transactions, errors, fault rules |
| `asyncpg` | 0.32.0 | Fake server | Pool, prepared statements, `executemany`, transactions, errors, fault rules |
| `redis` (redis-py) | 8.2.1 | Fake server | RESP2 and RESP3, pipelines, transactions, pub/sub, errors, fault rules; `redis.asyncio` with parallel connections |

- The Python clients ran on Python 3.11 on Windows only, against the protocol-level fakes in `test/fakes/`, **not against a real PostgreSQL or Redis**. The Python example app ran behind the command line in the same way.
- psycopg2 puts values into the SQL text, so they show up there and not as separate values. `--no-params` still removes them.
- Values that a client sends in binary are shown as text for the common types: numbers, text, UUID, dates and times, JSON and one-dimensional arrays of these. Other types are shown as hexadecimal bytes.
- Not tested: SQLAlchemy, Django and other layers on top of these clients, and clients in other languages. If one misbehaves, please open an issue with its name and version.

## Tech stack

TypeScript compiled to ESM, Node.js 22 or later, no runtime dependencies. Tests use `node:test`; Biome handles lint and formatting. The inspector and the site are plain HTML, CSS and JavaScript.

## Deploy the site

The landing page in `website/` is static and has no build step. `wrangler.toml` configures the Cloudflare Pages project `queryfall`.

```sh
npx wrangler login
npx wrangler pages project create queryfall --production-branch main
npx wrangler pages deploy website --project-name queryfall
```

Static files are cached for 30 days; when you change one, raise its `?v=` number.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Security reports: [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)
