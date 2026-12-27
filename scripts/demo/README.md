# Demo media

Regenerates `website/demo-data.json`, `assets/demo.mp4`, `assets/demo.gif`, `assets/og-preview.png` and `website/poster.jpg`.

Needs Node 22.18 or later, `ffmpeg` and `ffprobe` on PATH, and free ports 18300 and 18301. One-time setup:

```sh
npm ci
cd scripts/demo && npm install && npx playwright install chromium
```

To reuse an existing Playwright install, skip the second line and set `PLAYWRIGHT_DIR` to the folder that contains its `node_modules`.

Then, from `scripts/demo/`:

```sh
node capture.mjs
node record.mjs
node og.mjs --data ../../website/demo-data.json --out ../../assets/og-preview.png
```

- Everything shown is real output of the example shop in `examples/shop`, which runs on the in-repo fake Postgres and Redis servers. The timings are therefore those of the fakes, not of a database.
- `record.mjs` drives the real inspector in Chromium. It only adds the caption bar and the pointer.
- `terminal-player.js` and `terminal-player.css` are also used by the website. Keep the copies in `website/` identical.
- Copy `assets/og-preview.png` to `website/` after you change it.

`assets/logo.svg` is written by hand.
