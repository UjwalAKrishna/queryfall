# Launch pack

Post only after the repository is public, the package is on npm and the site is deployed. Fill in every bracketed placeholder, or delete the sentence.

## Product Hunt

Tagline:

> See every query a request causes, in any stack

Description:

> queryfall is a debug toolbar that lives outside your app. Put it in front of your dev command and see the Postgres queries, Redis commands and outbound calls behind each request, with N+1 grouping, run comparison and fault injection. No code change. MIT licensed.

First comment:

> Hi, I made queryfall. [Your own experience here.]
>
> Some frameworks have a toolbar that shows the queries behind a page. Many stacks do not. queryfall does it from the network side: it starts your dev command with DATABASE_URL and REDIS_URL pointing at local proxies, and reads the protocols as they go by.
>
> The hard part is knowing which request a query belongs to, because the connection does not say. So every call is labelled. With trace ids in SQL comments, or in serial mode, where requests run one at a time, the match is exact. Otherwise it goes by time and says "probable".
>
> It is for local development only, and does not support MySQL, MongoDB or TLS to the database. The automated tests use the Node.js clients pg and ioredis, and psycopg, psycopg2, pg8000, asyncpg and redis-py from Python (these against fake servers only). If a client in your language misbehaves, its name and version is the most useful thing you can send me.

Gallery captions:

1. One page, thirteen queries: the N+1 is grouped
2. Compare two runs to see what a fix changed
3. Serial mode makes every match exact
4. Delay a query and see how the app copes

## Hacker News

Title:

> Show HN: Queryfall – a debug toolbar for any stack, built from wire-protocol proxies

First comment:

> queryfall runs your dev command behind an HTTP reverse proxy and puts Postgres and Redis protocol proxies behind it, by rewriting PORT, DATABASE_URL and REDIS_URL. You get a waterfall per request, repeated statements grouped by shape, a diff of two requests, and rules that delay or fail matching queries.
>
> The interesting problem is attribution. From outside the process, nothing links a query to a request. There are three answers in it: a trace id in a SQL comment (exact), a serial mode that queues requests so that only one can be the cause (exact, unless the app does background work), and a time window (a guess). The guess is fine when you click through pages one at a time. With many overlapping requests it is wrong more often than right, so the interface labels it "probable" and offers serial mode.
>
> Failing a query is done by sending the server a statement that must fail and rewriting the error, so that an open transaction is really aborted.
>
> Limits: development only, no TLS to the database, no MySQL, HTTPS calls show host and time only. Tested in CI against Postgres 14 and 18 and Redis 6 and 8 with pg and ioredis, and against fake servers with psycopg, psycopg2, pg8000, asyncpg and redis-py; other clients are untested. Node 22+, no runtime dependencies.
>
> [Your own reason for building it.]

## Reddit

Read each subreddit's rules on self-promotion before posting; they change.

### r/PostgreSQL

Title: A local proxy that shows which HTTP request caused which query

> I wrote a small protocol proxy for development. It sits between the app and Postgres, handles the simple and extended protocols, and groups statements that differ only in their values, so an N+1 is easy to see. It can also delay or fail statements that match a pattern; a failed one aborts the transaction like a real error.
>
> Matching queries to requests is exact with a traceparent comment in the SQL or with requests run one at a time. Otherwise it is a guess by time and is labelled as one. No TLS to the server, and not for production.
>
> [repository link]

### r/node

Title: Seeing the queries behind each request without instrumenting the app

> `npx queryfall run -- npm run dev` starts your app with DATABASE_URL and REDIS_URL pointing at local proxies and shows a waterfall for each request. No import, no middleware. Tested with pg and ioredis, and with the common Python clients against fake servers.
>
> It needs the app to read those variables. How do you look for N+1 queries today?
>
> [repository link]

## X

1. Some frameworks have a debug toolbar that shows the queries behind a page. I wanted one for every stack, so I built queryfall. [demo video]
2. `npx queryfall run -- <your dev command>`. It points DATABASE_URL and REDIS_URL at local proxies and reads the protocols. No code change.
3. Each request gets a waterfall of SQL, Redis and outbound calls. Statements that repeat with other values are grouped, so an N+1 stands out.
4. It labels every match: exact (trace id or serial mode) or only probable (by time). It does not pretend to know.
5. Delay or fail a query and see how your app copes.
6. Local development only. Postgres and Redis. MIT. [repository link]

## LinkedIn

> When a page is slow, the first question is which queries it ran. In many stacks that takes longer to answer than it should.
>
> I built queryfall, an open source tool that runs in front of your local app and shows the Postgres queries, Redis commands and outbound calls behind each request. It reads the network protocols, so nothing has to be added to the app.
>
> A tool outside the app cannot always know which request caused a query. queryfall says for each one whether the match is exact or only probable.
>
> [Your own experience here.]
>
> [repository link]

## Directories

Verify before submitting that each still accepts free submissions: Terminal Trove, Console.dev, AlternativeTo, LibHunt, DevHunt, Uneed, Peerlist Launchpad.

## Awesome lists

Read each list's contribution guide first. One pull request per list. Candidates: lists for PostgreSQL, Redis, Node.js and developer tools (verify).

Suggested entry:

> [queryfall](https://github.com/UjwalAKrishna/queryfall) - Shows the Postgres queries, Redis commands and outbound calls caused by each request to a local app.

## Questions to expect

**Why not OpenTelemetry?** It gives exact answers and works in production, but the app has to be instrumented. queryfall is for when it is not. If your SQL already carries `traceparent` comments, queryfall uses them.

**Can I trust it with concurrent requests?** With trace ids or serial mode, yes, within the limits in the README. By time only, no, and it says so.

**Does it work with my ORM?** If it reads `DATABASE_URL` and speaks the Postgres protocol without TLS, it should. The test suite has `pg` and `ioredis`, and psycopg, psycopg2, pg8000, asyncpg and redis-py against fake servers. No ORM is in it.
