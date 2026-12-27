// Starts the example shop behind the built CLI, on the default ports.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const APP = 'http://localhost:18300';
export const INSPECTOR = 'http://localhost:18301';
export const fromRepo = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** Resolves once the shop answers. `log()` returns everything printed so far. */
export async function startShop(...flags) {
  const env = { ...process.env, FORCE_COLOR: '1' };
  for (const name of ['DATABASE_URL', 'REDIS_URL', 'NO_COLOR']) delete env[name];
  const child = spawn(process.execPath, [fromRepo('examples/shop/start.ts'), ...flags], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
  }
  const deadline = Date.now() + 20_000;
  while (!output.includes('shop listening')) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`The shop did not start:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return {
    log: () => output,
    stop: () => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
      else child.kill('SIGTERM');
    },
  };
}

export async function visit(path, method = 'GET') {
  const response = await fetch(`${APP}${path}`, { method });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  await response.text();
}
