import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const entry = path.resolve(process.argv[2]);
const dir = await mkdtemp(path.join(tmpdir(), 'tfc-release-runtime-'));
const child = spawn(process.execPath, [entry], {
  cwd: dir,
  env: {
    PATH: process.env.PATH || '',
    HOME: dir,
    DATA_DIR: path.join(dir, 'data'),
    PORT: '0',
    HOST: '127.0.0.1',
    AUTO_BUILD: 'off',
    OCW_TASKS_ADAPTER: 'builtin',
    OCW_TASKS_STORAGE: 'sqlite',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
try {
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout: ' + log)), 15000);
    child.stdout.on('data', (chunk) => {
      log += chunk;
      const m = log.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
    child.stderr.on('data', (chunk) => {
      log += chunk;
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`exit ${code}: ${log}`));
    });
  });
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  if (entry.includes('/ocw-server/')) {
    const ready = await fetch(base + '/ready');
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).ok, true);
  }
  console.log('installed runtime OK', path.basename(path.dirname(entry)), base);
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  await rm(dir, { recursive: true, force: true });
}
