# Security Policy

## Supported versions

Only the latest release of queryfall receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them through GitHub private vulnerability reporting: **Security** tab, **Report a vulnerability**. Include the queryfall version, the Node.js version, the steps to reproduce and the impact you expect.

You can expect an acknowledgement within a few business days. Confirmed issues are fixed in a new release.

## What queryfall can see

queryfall is for local development. It sits between your app and its database, so it sees every statement and value.

- Everything is kept in memory and is gone when the session ends. Nothing is written to disk or sent anywhere.
- The proxies and the inspector listen on the loopback interface only. Any program or user on the same machine can connect to them, as with a local database.
- The inspector refuses requests with a foreign `Host` or `Origin` header, so other websites cannot read it through your browser.
- Database passwords (Postgres password messages, Redis `AUTH` and `HELLO`) are forwarded and never recorded. Values inside statements are recorded unless you pass `--no-params`.
- TLS to the database is not supported. A client that would accept either is told to continue without encryption, so do not point queryfall at a database across an untrusted network.
- HTTPS calls of the app are tunnelled and never decrypted.
