# queryfall: specification

## Problem

Framework debug toolbars show the queries behind a request, but only for their own framework. Developers of Express, FastAPI,
Go, Rails API or mixed stacks have no equivalent. queryfall sits on the network instead of inside the app: an HTTP reverse proxy
in front of it and wire-protocol proxies for Postgres and Redis behind it, so it needs no code change and no library.

It is a development tool. It is not for production.

## First version

1. `queryfall run -- <dev command>` starts the proxies, rewrites `DATABASE_URL`, `REDIS_URL` and `PORT` for the child process
   and runs it. `HTTP_PROXY` and `HTTPS_PROXY` point outbound calls at a local forward proxy.
2. Request list.
3. Per-request waterfall of queries, Redis commands and outbound calls.
4. N+1 grouping: statements of the same shape repeated inside one request.
5. Diff of two runs of the same request.
6. Correlation, always labelled:
   - exact, by trace id: a SQL comment (or a header on a plain HTTP outbound call) carries the trace id or request id;
   - exact, by serial mode: requests are queued so that one runs at a time;
   - probable: the call started while the request was open, or within 250 ms after it ended;
   - unattributed: no request was open.
7. Fault injection: add latency to, or fail, queries and Redis commands that match a text or regular expression.
8. Local web UI on the loopback interface.

## Command line

```text
queryfall run [flags] -- <command> [args]
queryfall list [--json]
queryfall show <id> [--json]
queryfall diff <a> <b> [--json]
```

`list`, `show` and `diff` read from a running `queryfall run` over its local API.

| Flag (`run`) | Meaning |
| :-- | :-- |
| `--port <n>` | Port to open in the browser (default 18300) |
| `--ui-port <n>` | Inspector port (default 18301; also accepted by list, show and diff) |
| `--app-port <n>` | Port the app listens on, for apps that ignore `PORT` (default: a free port from 20000 to 23999) |
| `--serial` | Queue concurrent requests so correlation is exact |
| `--delay <ms>:<match>` | Add latency to matching queries; repeatable |
| `--fail <match>` | Fail matching queries; repeatable |
| `--n1 <n>` | Repeats that count as N+1 (default 5) |
| `--keep <n>` | Requests kept in memory (default 500) |
| `--env-file <file>` | Where to look for the URLs if they are not in the environment (default `.env`) |
| `--database-env <NAME>` | Variable that holds the Postgres URL (default `DATABASE_URL`) |
| `--redis-env <NAME>` | Variable that holds the Redis URL (default `REDIS_URL`) |
| `--no-outbound` | Do not set `HTTP_PROXY` and `HTTPS_PROXY` |
| `--no-params` | Drop bind values and literals when capturing |
| `--json` | Print one JSON object per finished request on stdout; the app's stdout moves to stderr |
| `--quiet` | Do not print a line per request |

Exit codes: `run` exits with the code of the child process (128 + signal number if it was killed), or 2 if queryfall could not
start. `list` and `show` exit 0, or 2 on error. `diff` exits 0 when both requests made the same calls, 1 when they did not, 2 on error.

## Behaviour that must hold

- Bytes are forwarded unchanged unless a fault rule matches. If a stream cannot be parsed, that connection falls back to plain
  forwarding and stops being recorded.
- Bind values sent in binary are shown as text for numbers, text, UUID, dates and times, JSON and one-dimensional arrays, and as
  hexadecimal bytes otherwise.
- Commands that only set up a connection (`HELLO`, `AUTH`, `CLIENT`, `SELECT`, the reset of a pool) never count as an N+1.
- Nothing is labelled exact on timing alone unless serial mode had a single request in flight.
- The port chosen for the app is free on every local address and outside the ephemeral ranges of Linux, macOS and Windows, because
  the app may take many seconds to open it. The command is never started twice; a port conflict is explained instead.
- Passwords in the Postgres startup and Redis `AUTH` / `HELLO` are never recorded.
- Everything stays in memory. The only network connections are the ones the app makes.
- The UI and the proxies listen on loopback only. The UI rejects other `Host` headers and cross-origin writes.

## Dependencies

Runtime: none. Node.js 22 or later.

Development: `typescript`, `@biomejs/biome`, `@types/node`; `pg` and `ioredis` (real client libraries, used by the tests and the
example app to exercise the proxies), `@types/pg`. The Python tests need a virtual environment with
`test/python/requirements.txt`: `psycopg`, `psycopg2`, `pg8000`, `asyncpg`, `redis`.

## Tests

- Unit: SQL shapes and comments, RESP and Postgres framing split at every byte, grouping, diff, fault rules, URL rewriting.
- Integration with in-repo protocol-level fake Postgres and Redis servers and the real `pg` and `ioredis` clients.
- The same fakes with Python client libraries and a Python version of the example app, when `TEST_PYTHON` names an interpreter.
- Correlation under concurrency in all modes against known ground truth.
- End to end: the built CLI running the example app.
- CI also runs the example app against real Postgres and Redis service containers.

## Left out

MySQL, MongoDB, TLS to the database or Redis, production use, accounts, request replay, request and response bodies, decrypting HTTPS
calls, injecting a toolbar into pages, faults on outbound calls, Redis Cluster and Sentinel, Unix sockets, `PGHOST`-style variables.
