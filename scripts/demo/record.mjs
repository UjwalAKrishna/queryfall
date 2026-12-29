// Records the real inspector while the example shop runs, and produces demo.mp4, demo.gif and poster.jpg.
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadData, loadPlaywright, startServer } from './lib.mjs';
import { fromRepo, INSPECTOR, startShop, visit } from './shop.mjs';

const SIZE = { width: 1920, height: 1080 };
/** The page is laid out as if it were 1280x720, so that the text stays readable in the GIF. */
const ZOOM = 1.5;
const MP4_LIMIT = 10_000_000;
const GIF_LIMIT = 5_000_000;
const GIF_ATTEMPTS = [
  { fps: 12, width: 960 },
  { fps: 10, width: 960 },
  { fps: 8, width: 960 },
  { fps: 8, width: 800 },
  { fps: 6, width: 800 },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', (error) => reject(new Error(`${cmd} could not start (is it on PATH?): ${error.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited with ${code}:\n${err}`))));
  });
}
const ffmpeg = (...args) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

/** Zooms the inspector and adds a caption line and a visible pointer. */
async function dress(page) {
  await page.evaluate((zoom) => {
    const style = document.createElement('style');
    style.textContent = `
      html { overflow: hidden; }
      body { zoom: ${zoom}; height: calc(100vh / ${zoom}) !important; padding-bottom: 54px; }
      #demo-caption { position: fixed; inset: auto 0 0; height: 54px; display: grid; place-items: center;
        background: #ffb454; color: #1d1300; font: 650 21px system-ui, "Segoe UI", sans-serif; }
      #demo-pointer { position: fixed; left: 0; top: 0; z-index: 9; width: 22px; height: 22px; margin: -11px; border-radius: 50%;
        background: rgb(255 180 84 / 0.45); border: 2px solid #ffb454; pointer-events: none; transition: transform 0.45s ease; }`;
    const caption = Object.assign(document.createElement('div'), { id: 'demo-caption' });
    const pointer = Object.assign(document.createElement('div'), { id: 'demo-pointer' });
    pointer.style.transform = 'translate(640px, 330px)';
    document.head.append(style);
    document.body.append(caption, pointer);
  }, ZOOM);
}

const say = (page, text) =>
  page.evaluate((value) => {
    document.querySelector('#demo-caption').textContent = value;
  }, text);

/** Moves the pointer to an element, waits for it to arrive, and clicks. */
async function click(page, target) {
  const locator = typeof target === 'string' ? page.locator(target).first() : target;
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Not on screen: ${target}`);
  await page.evaluate(
    ([x, y]) => {
      document.querySelector('#demo-pointer').style.transform = `translate(${x}px, ${y}px)`;
    },
    [(box.x + Math.min(box.width / 2, 260)) / ZOOM, (box.y + box.height / 2) / ZOOM],
  );
  await sleep(650);
  await locator.click();
}

async function tour(page, origin) {
  await page.goto(`${origin}/intro.html`);
  await page.waitForFunction(() => window.__play);
  await sleep(700);
  await page.evaluate(() => window.__play());
  await sleep(2300);

  await page.goto(INSPECTOR);
  await page.waitForSelector('.empty');
  await dress(page);
  await say(page, 'Use your app. Each request shows up with the calls it caused.');
  await sleep(1500);
  await visit('/customers');
  await sleep(600);
  await visit('/orders');
  await sleep(1400);
  await click(page, '#requests li:first-child button');
  await say(page, 'One page, 13 queries: the same lookup ran once per row (N+1).');
  await sleep(4200);
  await click(page, '#detail .switch input');
  await say(page, 'Repeated calls on one line show where the time went.');
  await sleep(3600);

  await visit('/orders?join');
  await say(page, 'Fix it, load the page again, and compare the two runs.');
  await sleep(1300);
  await click(page, '#requests li:first-child button');
  await sleep(1500);
  await click(page, 'button:has-text("Compare with previous run")');
  await sleep(4300);

  await say(page, 'Several requests at once: matching by time is only a guess, and is labelled so.');
  await Promise.all([visit('/orders'), visit('/customers'), visit('/orders?join')]);
  await sleep(600);
  await click(page, '#requests button:has(.flag)');
  await sleep(4000);
  await say(page, 'Serial mode runs one request at a time. Now every match is exact.');
  await click(page, '#serial');
  await sleep(500);
  await Promise.all([visit('/orders'), visit('/customers'), visit('/orders?join')]);
  await sleep(500);
  await click(page, '#requests li:first-child button');
  await sleep(4000);

  await say(page, 'Slow a query down, or fail it, and see how the app copes.');
  await click(page, '#faults-toggle');
  await sleep(400);
  await click(page, '#fault-form [name=match]');
  await page.keyboard.type('FROM customers', { delay: 60 });
  await click(page, '#fault-form [type=submit]');
  await sleep(500);
  await visit('/customers');
  await sleep(400);
  await click(page, '#requests li:first-child button');
  await sleep(4200);
}

async function record(workDir) {
  const { chromium } = loadPlaywright();
  const shop = await startShop();
  const data = await loadData(fromRepo('website/demo-data.json'));
  data.scenes[0].steps = [
    { type: 'command', text: 'queryfall run -- node app.js' },
    { type: 'output', text: shop.log() },
  ];
  const server = await startServer(data);
  let browser;
  try {
    browser = await chromium.launch();
    const context = await browser.newContext({
      viewport: SIZE,
      colorScheme: 'dark',
      bypassCSP: true, // for the caption and the pointer, which are not part of the product
      recordVideo: { dir: workDir, size: SIZE },
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error(`page error: ${error.message}`));
    await tour(page, server.origin);
    await context.close();
    return await page.video().path();
  } finally {
    await browser?.close();
    server.close();
    shop.stop();
  }
}

async function makeGif(source, target, workDir) {
  const palette = path.join(workDir, 'palette.png');
  for (const { fps, width } of GIF_ATTEMPTS) {
    const filter = `fps=${fps},scale=${width}:-2:flags=lanczos`;
    await ffmpeg('-i', source, '-vf', `${filter},palettegen=stats_mode=full`, '-frames:v', '1', '-update', '1', palette);
    await ffmpeg('-i', source, '-i', palette, '-lavfi', `${filter}[v];[v][1:v]paletteuse=dither=none:diff_mode=rectangle`, '-loop', '0', target);
    const { size } = await stat(target);
    console.log(`demo.gif: ${width} px, ${fps} fps, ${mb(size)}`);
    if (size < GIF_LIMIT) return;
  }
  throw new Error('demo.gif is 5 MB or more');
}

const workDir = await mkdtemp(path.join(os.tmpdir(), 'queryfall-demo-'));
try {
  const video = await record(workDir);
  const mp4 = fromRepo('assets/demo.mp4');
  // The first moments are a blank page.
  await ffmpeg('-i', video, '-ss', '0.6', '-an', '-vf', 'fps=30,scale=in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '21', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-movflags', '+faststart', mp4);
  const seconds = Number(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp4]));
  const { size } = await stat(mp4);
  console.log(`demo.mp4: ${seconds.toFixed(1)} s, ${mb(size)}`);
  if (seconds < 30 || seconds > 60 || size >= MP4_LIMIT) throw new Error('demo.mp4 must be 30-60 s and under 10 MB');
  await makeGif(mp4, fromRepo('assets/demo.gif'), workDir);
  await copyFile(mp4, fromRepo('website/demo.mp4'));
  await ffmpeg('-ss', '19', '-i', mp4, '-vf', 'scale=1280:-2', '-frames:v', '1', '-q:v', '5', fromRepo('website/poster.jpg'));
} finally {
  await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
}
