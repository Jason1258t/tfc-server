import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { scriptsRuntime } from '../pack-server/lib/scripts-runtime.mjs';
import { openJobs } from '../pack-server/lib/jobs.mjs';
import { openSite } from '../pack-server/lib/site.mjs';

const workerFile = fileURLToPath(new URL('../pack-server/worker.mjs', import.meta.url));
const version = '0.2.1';
test('standalone build uses pinned Scripts, not any site checkout even when pull=true', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tfc-pack-installed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tools = path.join(dir, 'tools');
  const site = path.join(dir, 'site-must-not-exist');
  const data = path.join(dir, 'data');
  const snapshot = '20261222-000000-aaaa';
  await fs.mkdir(tools);
  await fs.writeFile(
    path.join(tools, 'package.json'),
    JSON.stringify({ name: '@tfc/scripts', version, type: 'module' }),
  );
  await fs.writeFile(
    path.join(tools, 'pack.mjs'),
    `import fs from 'node:fs'; import path from 'node:path';
    export async function runPack({input,outDir,cacheDir,instanceDir,dryRun}) {
      if (!dryRun || !fs.existsSync(path.join(input,'config/x.toml'))) throw Error('input');
      fs.writeFileSync(path.join(outDir,'pack-proof.json'), JSON.stringify({input,cacheDir,instanceDir,cwd:process.cwd()}));
      return {parts:{config:{}},firestore:[],render:null};
    }`,
  );
  await fs.writeFile(
    path.join(tools, 'publish-data.mjs'),
    `export const dataFiles = () => ['pack-proof.json'];
    export const publishData = () => { throw Error('forbidden'); };`,
  );
  await fs.writeFile(
    path.join(tools, 'firestore-rest.mjs'),
    `export const DOCS = 'https://invalid.invalid'; export function token() { throw Error('forbidden'); }`,
  );
  assert.throws(() => scriptsRuntime({ dir: tools, version: '0.0.0' }), /ожидался/);
  assert.throws(() => scriptsRuntime({ dir: 'relative', version }), /абсолютный/);
  await fs.mkdir(path.join(data, 'snapshots'), { recursive: true });
  await fs.mkdir(path.join(data, 'blobs'));
  const blob = 'fake fixture';
  const sha256 = createHash('sha256').update(blob).digest('hex');
  await fs.writeFile(path.join(data, 'blobs', sha256), blob);
  await fs.writeFile(
    path.join(data, 'snapshots', snapshot + '.json'),
    JSON.stringify({ id: snapshot, files: [{ path: 'config/x.toml', sha256 }] }),
  );
  const jobs = openJobs(data, {
    repoDir: site,
    scripts: () => scriptsRuntime({ dir: tools, version }),
    workerFile,
    packRoot: data,
    managedRepo: true,
    repoUrl: 'https://invalid.invalid',
    repoBranch: 'main',
    timeoutMs: 2000,
  });
  const enqueued = await jobs.enqueue({ kind: 'build', snapshot, pull: true, publish: 'none', by: 'fixture' });
  const until = Date.now() + 5000;
  while (Date.now() < until && jobs.list()[0]?.state !== 'done' && jobs.list()[0]?.state !== 'failed') await sleep(20);
  const result = await jobs.get(enqueued.id);
  assert.equal(jobs.list()[0].state, 'done', JSON.stringify(result));
  assert.equal(jobs.list()[0].scriptsVersion, version);
  const proof = JSON.parse(await fs.readFile(path.join(data, 'data', snapshot, 'pack-proof.json'), 'utf8'));
  assert.equal(await fs.realpath(proof.cwd), await fs.realpath(data));
  assert.equal(proof.cacheDir, path.join(data, 'cache'));
  await assert.rejects(fs.stat(site), { code: 'ENOENT' });
  const addonFile = path.join(data, 'catalog.json');
  const siteApi = openSite(data, {
    repoDir: site,
    scripts: () => scriptsRuntime({ dir: tools, version }),
    addonCatalogFile: addonFile,
    media: {},
  });
  await assert.rejects(siteApi.addons({}), /catalog.json/);
});
