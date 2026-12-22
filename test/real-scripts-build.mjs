/** Acceptance of the exact standalone Scripts npm install, not a mock. No network or publication needed. */
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { openJobs } from '../pack-server/lib/jobs.mjs';
import { scriptsRuntime } from '../pack-server/lib/scripts-runtime.mjs';

const [tools, version] = process.argv.slice(2);
const runtime = () => scriptsRuntime({ dir: tools, version });
assert.equal(runtime().version, version);
const dir = await mkdtemp(path.join(tmpdir(), 'tfc-real-config-build-'));
try {
  const data = path.join(dir, 'data');
  const oldSite = path.join(dir, 'absent-site');
  const snapshot = '20261222-000000-bbbb';
  const file = 'config/test-server.toml';
  const blob = '[General]\nmaxItems = 12\n';
  const sha256 = createHash('sha256').update(blob).digest('hex');
  await mkdir(path.join(data, 'snapshots'), { recursive: true });
  await mkdir(path.join(data, 'blobs'));
  await writeFile(path.join(data, 'blobs', sha256), blob);
  await writeFile(
    path.join(data, 'snapshots', snapshot + '.json'),
    JSON.stringify({ id: snapshot, files: [{ path: file, sha256 }] }),
  );
  const jobs = openJobs(data, {
    repoDir: oldSite,
    scripts: runtime,
    workerFile: fileURLToPath(new URL('../pack-server/worker.mjs', import.meta.url)),
    packRoot: data,
    managedRepo: true,
    repoUrl: 'https://invalid.invalid',
    repoBranch: 'main',
    timeoutMs: 30000,
  });
  const j = await jobs.enqueue({ kind: 'build', snapshot, publish: 'none', pull: true, by: 'fixture' });
  const until = Date.now() + 35000;
  while (Date.now() < until && ['running', 'queued'].includes(jobs.list()[0]?.state)) await sleep(20);
  const result = await jobs.get(j.id);
  assert.equal(jobs.list()[0].state, 'done', JSON.stringify(result));
  assert.equal(jobs.list()[0].scriptsVersion, version);
  const output = path.join(data, 'data', snapshot);
  const docs = JSON.parse(await readFile(path.join(output, '.firestore.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(output, '.build.json'), 'utf8'));
  assert.equal(docs.length, 1);
  assert.equal(manifest.configDocs, 1);
  assert.deepEqual(manifest.parts, ['config']);
  await assert.rejects(stat(oldSite), { code: 'ENOENT' });
  console.log(
    JSON.stringify({
      ok: true,
      scriptsVersion: version,
      parts: manifest.parts,
      configDocs: manifest.configDocs,
      oldSiteAbsent: true,
      publish: 'none',
    }),
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
