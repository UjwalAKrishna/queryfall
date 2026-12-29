# Contributing to queryfall

Thanks for considering a contribution. This document covers local setup, how the code is laid out, the branch and commit conventions, and how to open a pull request.

## Setup

Requirements: Node.js 22.18 or newer (the tests run the TypeScript sources directly) and npm. No database is needed: the tests bring protocol-level fake Postgres and Redis servers.

```sh
git clone https://github.com/UjwalAKrishna/queryfall.git
cd queryfall
npm ci
npm run example
```

`npm run example` starts a small shop behind queryfall. Open <http://localhost:18300/orders> and then the inspector on <http://localhost:18301>.

Before opening a pull request, run the same checks CI runs:

```sh
npm run lint
npm run typecheck
npm run build
npm test
```

To run the end-to-end tests against real servers, set both URLs:

```sh
TEST_DATABASE_URL=postgres://user:password@localhost:5432/scratch TEST_REDIS_URL=redis://localhost:6379 node --test test/cli.test.ts
```

The example creates the tables `customers` and `orders`, so use a scratch database.

To run the tests with Python client libraries, install them into a virtual environment and name its interpreter. Without `TEST_PYTHON` these tests are skipped.

```sh
python -m venv .venv
.venv/bin/pip install -r test/python/requirements.txt
TEST_PYTHON=.venv/bin/python npm test
```

## Layout

| Path | What it does |
| :-- | :-- |
| `src/recorder.ts` | Matches calls to requests and decides between exact and probable |
| `src/gate.ts` | The queue behind serial mode |
| `src/http-proxy.ts`, `src/outbound.ts` | Reverse proxy in front of the app, forward proxy behind it |
| `src/pg/`, `src/redis/` | Wire protocol framing (`protocol.ts`), one connection (`session.ts`), sockets (`proxy.ts`) |
| `src/shape.ts`, `src/analyze.ts` | Statement shapes, N+1 grouping, diff |
| `ui/` | The inspector page |
| `test/fakes/` | Fake Postgres and Redis servers |
| `test/python/` | The steps each Python client library runs |

`test/correlation.test.ts` checks the matching against known ground truth under concurrent load. A change that labels a wrong match as exact must fail there.

## Branches

Branch from `develop` and use one of these prefixes, followed by a short kebab-case description: `feat/`, `fix/`, `core/`, `docs/`, `chore/`, `refactor/`.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>): <short imperative summary>`. One logical change per commit, lower-case subject, no trailing full stop.

```
feat(redis): record RESP3 push replies
fix(postgres): keep the statement text after a failed parse
docs(readme): document the --json flag
```

## Pull requests

- Open pull requests against `develop`, not `main`.
- Keep them focused, and describe what changed and how you tested it.
- Make sure CI passes on Linux, macOS and Windows.

## Scope

queryfall is a local development tool with no runtime dependencies. Features outside [SPEC.md](SPEC.md) are unlikely to be accepted without a discussion first; please open an issue.

## Conduct

Participation in this project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
