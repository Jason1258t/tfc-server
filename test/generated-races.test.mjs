import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { generatedGate } from '../pack-server/lib/generated-gate.mjs';
import { openJobs } from '../pack-server/lib/jobs.mjs';
import { lockGeneratedRuntime } from '../pack-server/lib/generated-runtime.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test('real enqueue holds gate while durable save is pending and through worker completion', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'generated-admission-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workerFile = path.join(dir, 'worker.mjs');
  await fs.writeFile(
    workerFile,
    `import fs from 'node:fs'; import path from 'node:path';
    const spec = JSON.parse(fs.readFileSync(process.argv[2]));
    fs.writeFileSync(path.join(spec.dataDir, 'jobs', spec.id + '.result.json'), JSON.stringify({kind:spec.kind,snapshot:spec.snapshot}));`,
  );
  const gate = generatedGate();
  const jobs = openJobs(dir, {
    repoDir: dir,
    scripts: () => ({ version: 'test', root: dir }),
    workerFile,
    packRoot: dir,
    timeoutMs: 2000,
    generatedGate: gate,
  });
  const entered = deferred(),
    resume = deferred();
  const rename = fs.rename;
  let paused = false;
  fs.rename = async (from, to) => {
    if (!paused && /\/j\d.*\.json$/.test(to) && !to.endsWith('.spec.json')) {
      paused = true;
      entered.resolve();
      await resume.promise;
    }
    return rename(from, to);
  };
  t.after(() => {
    fs.rename = rename;
    resume.resolve();
  });
  const request = jobs.enqueue({ kind: 'publish', snapshot: '20261222-000000-aaaa', by: 'Приёмка' });
  await entered.promise;
  assert.equal(jobs.busy().queued.length, 0, 'old busy() alone would say idle');
  assert.equal(jobs.generatedReferences().accepting, 1);
  await assert.rejects(
    gate.exclusive(async () => {}),
    /занят/,
  );
  resume.resolve();
  await request;
  await jobs.drain();
  assert.equal(gate.state().leases.length, 0);
  assert.equal(jobs.generatedReferences().jobs[0].state, 'done');
});
test('exclusive GC rejects real enqueue before jobs map or disk can change', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'generated-exclusive-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gate = generatedGate(),
    jobs = openJobs(dir, { generatedGate: gate });
  await gate.exclusive(async () => {
    await assert.rejects(jobs.enqueue({ kind: 'publish', snapshot: '20261222-000000-aaaa' }), /окно обслуживания/);
    assert.deepEqual(jobs.generatedReferences(), { accepting: 0, jobs: [] });
    assert.deepEqual(await fs.readdir(path.join(dir, 'jobs')), []);
  });
});
test('runtime singleton refuses second process and stale/unknown owner; release checks token', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'generated-singleton-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const release = lockGeneratedRuntime(dir);
  assert.throws(() => lockGeneratedRuntime(dir), /уже занят/);
  release();
  const release2 = lockGeneratedRuntime(dir);
  await fs.writeFile(
    path.join(dir, '.generated-runtime-lock', 'owner.json'),
    JSON.stringify({ token: 'unknown', pid: 0 }),
  );
  release2();
  assert.throws(() => lockGeneratedRuntime(dir), /уже занят/);
});

test('low-space guard covers every enqueue including automatic builds, without accepting a job', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'generated-low-space-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gate = generatedGate(),
    jobs = openJobs(dir, { generatedGate: gate, minFreeBytes: Number.MAX_SAFE_INTEGER });
  await assert.rejects(jobs.enqueue({ kind: 'build', snapshot: '20261222-000000-aaaa' }), (e) => e.status === 507);
  assert.deepEqual(jobs.generatedReferences(), { accepting: 0, jobs: [] });
  assert.equal(gate.state().leases.length, 0);
});
