# Distribution plan

Work through the steps in order. Items marked "verify" depend on a third party and were not tested.

## Repository metadata

Description:

> Debug toolbar for any stack: see the Postgres queries, Redis commands and outbound calls each HTTP request caused.

Homepage: `https://queryfall.pages.dev`

Topics: `postgres`, `redis`, `sql`, `n-plus-one`, `debugging`, `debug-toolbar`, `proxy`, `performance`, `developer-tools`, `devtools`, `local-development`, `query-analyzer`, `cli`, `nodejs`, `typescript`

These are already set.

## 1. Make the repository public

Do this before the first release. npm does not generate provenance for private repositories, and `release.yml` publishes with `--provenance`.

- [ ] Check the history for anything that should not be public
- [ ] Settings > General > Change visibility
- [ ] Enable private vulnerability reporting (SECURITY.md points to it)

## 2. npm

- [ ] `npm view queryfall` still returns "not found"
- [ ] Create a short-lived npm access token that may publish
- [ ] GitHub: Settings > Environments, create `npm`; add the token as the secret `NPM_TOKEN`. `release.yml` uses it when it exists.
- [ ] After the first publish: npmjs.com > package settings > trusted publisher, with owner `UjwalAKrishna`, repository `queryfall`, workflow `release.yml`, environment `npm` (verify)
- [ ] Then delete the secret and revoke the token. Without the secret the workflow uses trusted publishing.

## 3. Release v1.0.0

- [ ] On a release branch from `develop`, replace "Unreleased" in `CHANGELOG.md` with the date, and merge it into `main` through a pull request
- [ ] After CI passes on `main`:

```sh
git checkout main && git pull
git tag v1.0.0
git push origin v1.0.0
```

- [ ] Watch `release.yml`: it publishes to npm and creates the GitHub Release
- [ ] In an empty directory, run `npx queryfall --version`

## 4. Website

- [ ] Deploy with the commands in the README ("Deploy the site"). If the project name `queryfall` is taken on Cloudflare Pages, the address changes: update the canonical and `og:` tags, `sitemap.xml`, `robots.txt`, `package.json`, and `scripts/demo/capture.mjs`.
- [ ] Repository settings > Social preview: upload `assets/og-preview.png`
- [ ] Check the social card with a link preview tool

## 5. Before announcing

- [ ] Try it on a real Python project with a real database, and on one in Ruby or Go. The test suite covers the Node.js clients `pg` and `ioredis`, and five Python clients against fake servers only.
- [ ] Add what you learn to "What has been tested" in the README
- [ ] Fill in the placeholders in `launch-pack.md`

## 6. Announce

One channel a day, so that there is time to answer. Suggested order: Hacker News, r/PostgreSQL, r/node, X and LinkedIn, Product Hunt, directories and lists.

## 7. Afterwards

- [ ] Turn questions that come up twice into README or FAQ entries
- [ ] Label reports about client libraries, with name and version, so that a compatibility list can be built from facts
