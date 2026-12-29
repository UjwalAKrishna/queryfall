# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog and the project uses Semantic Versioning.

## [1.0.0] - 2026-12-29

Initial release.

### Added

- `queryfall run`: HTTP reverse proxy in front of the app, wire-protocol proxies for Postgres and Redis and a forward proxy for outbound calls behind it
- Request list, per-request waterfall, N+1 grouping and diff of two requests in a local web page
- Matching labelled exact (trace ids, serial mode) or probable (time)
- Fault rules that delay or fail matching queries and Redis commands
- A port for the app that the system does not hand out to other programs
- Readable bind values from clients that send them in binary, such as psycopg and asyncpg
- Example app in Python, and tests with psycopg, psycopg2, pg8000, asyncpg and redis-py
- `queryfall list`, `show` and `diff`, and `--json` output
