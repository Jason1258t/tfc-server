import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { generatedGate } from '../pack-server/lib/generated-gate.mjs';
import { openGeneratedStorage } from '../pack-server/lib/generated-storage.mjs';
import { writeGeneratedReceipt, digest, json, durableJson } from '../pack-server/lib/generated-evidence.mjs';

export async function fixture(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'generated-retention-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  for (const dir of ['data', 'jobs', 'snapshots', 'blobs', 'backups']) await fs.mkdir(path.join(dataDir, dir));
  for (const file of ['blobs/source', 'backups/backup', 'dev.sqlite'])
    await fs.writeFile(path.join(dataDir, file), 'не удалять');
  const ids = Array.from({ length: 7 }, (_, i) => `20261222-00000${i}-aaaa`);
  const jobs = [];
  for (const [i, id] of ids.entries()) {
    const dir = path.join(dataDir, 'data', id);
    await fs.mkdir(dir);
    const info = { snapshot: id, job: `j20261222-00000${i}-aaaa`, builtAt: new Date(i * 1000).toISOString() };
    await fs.writeFile(
      path.join(dir, 'payload.json'),
      options.largeCurrent && i === 6 ? Buffer.alloc(8 * 1024 * 1024, 65) : 'данные ' + i,
    );
    const payload = await fs.readFile(path.join(dir, 'payload.json'));
    const { createHash } = await import('node:crypto');
    const index = {
      snapshot: id,
      files: [
        {
          path: 'payload.json',
          size: payload.length,
          sha256: createHash('sha256').update(payload).digest('hex'),
        },
      ],
    };
    await durableJson(path.join(dir, '.index.json'), index);
    await durableJson(path.join(dir, '.build.json'), info);
    await durableJson(path.join(dataDir, 'snapshots', `${id}.json`), { id, files: [] });
    const job = {
      id: info.job,
      kind: 'build',
      snapshot: id,
      state: 'done',
      createdAt: new Date(i * 1000).toISOString(),
      finishedAt: new Date(i * 1000 + 500).toISOString(),
      result: { kind: 'build', snapshot: id, build: info },
    };
    jobs.push(job);
    await durableJson(path.join(dataDir, 'jobs', `${job.id}.json`), job);
    await durableJson(path.join(dataDir, 'jobs', `${job.id}.result.json`), job.result);
    await writeGeneratedReceipt(dataDir, job);
  }
  await durableJson(path.join(dataDir, 'generated-retention-policy.json'), {
    version: 1,
    pinned: [],
    inputs: [],
  });
  const refs = { current: ids[6], history: [{ id: ids[6] }, { id: ids[0] }], accepting: 0, jobs };
  const gate = generatedGate();
  let hook = async () => {};
  const open = (extra = {}) =>
    openGeneratedStorage({
      dataDir,
      gate,
      references: () => structuredClone(refs),
      enabled: true,
      acceptance: async () => ({ ok: true, synthetic: true }),
      fault: (point) => hook(point),
      ...options,
      ...extra,
    });
  const storage = await open();
  return {
    dataDir,
    ids,
    refs,
    gate,
    storage,
    open,
    fault: (fn) => {
      hook = fn;
    },
  };
}
const candidate = (plan) => plan.entries.find((e) => e.action === 'candidate').id;

test('dry-run does not mutate outputs; default off rejects every destructive API', async (t) => {
  const f = await fixture(t, { enabled: false });
  const plan = await f.storage.plan();
  assert.equal(plan.applyAllowed, false);
  assert.equal(plan.bytesReclaimed, 0);
  assert.deepEqual((await fs.readdir(path.join(f.dataDir, 'data'))).sort(), f.ids);
  for (const method of ['quarantine', 'recover', 'purge']) await assert.rejects(f.storage[method]({}), /выключен/);
});
test('quarantine, resume, restore, purge preserve all source namespaces', async (t) => {
  const f = await fixture(t);
  let plan = await f.storage.plan();
  const id = candidate(plan);
  let receipt = await f.storage.quarantine({ id, planSha256: plan.sha256 });
  assert.equal(receipt.state, 'quarantined');
  assert.equal(receipt.bytesReclaimed, 0);
  await assert.rejects(fs.stat(path.join(f.dataDir, 'data', id)), { code: 'ENOENT' });
  receipt = await f.storage.recover({ operation: receipt.operation, restore: true });
  assert.equal(receipt.state, 'restored');
  plan = await f.storage.plan();
  receipt = await f.storage.quarantine({ id, planSha256: plan.sha256 });
  await assert.rejects(
    f.storage.purge({ operation: receipt.operation, receiptSha256: receipt.sha256 }),
    /подтверждение/,
  );
  const purged = await f.storage.purge({
    operation: receipt.operation,
    receiptSha256: receipt.sha256,
    confirm: 'PURGE_GENERATED_OUTPUT',
  });
  assert.equal(purged.state, 'purged');
  assert.equal(purged.bytesReclaimed, receipt.allocatedBytes);
  assert.ok(purged.bytesReclaimed > 0);
  for (const file of ['blobs/source', 'backups/backup', 'dev.sqlite'])
    assert.equal(await fs.readFile(path.join(f.dataDir, file), 'utf8'), 'не удалять');
  assert.equal((await fs.readdir(path.join(f.dataDir, 'snapshots'))).length, 7);
});
test('activation, pin and pending admission invalidate approved plan', async (t) => {
  for (const kind of ['activation', 'pin', 'accepting', 'queued']) {
    const f = await fixture(t);
    const plan = await f.storage.plan();
    const id = candidate(plan);
    if (kind === 'activation') f.refs.current = id;
    if (kind === 'pin')
      await durableJson(path.join(f.dataDir, 'generated-retention-policy.json'), {
        version: 1,
        pinned: [id],
        inputs: [],
      });
    if (kind === 'accepting') f.refs.accepting++;
    if (kind === 'queued') f.refs.jobs.push({ id: 'pending', snapshot: id, state: 'queued' });
    await assert.rejects(f.storage.quarantine({ id, planSha256: plan.sha256 }), /устарел/);
    await fs.stat(path.join(f.dataDir, 'data', id));
  }
});
test('request/job/read leases block GC, exclusive GC refuses new activation or admission', async (t) => {
  const f = await fixture(t);
  const release = f.gate.enter('publish-save-pending');
  await assert.rejects(f.storage.plan(), /занят/);
  release();
  const plan = await f.storage.plan();
  let blocked = 0;
  f.fault(async (point) => {
    if (point === 'prepared') {
      for (const label of ['activation', 'new-admission', 'reader'])
        assert.throws(() => f.gate.enter(label), /окно обслуживания/);
      blocked++;
    }
  });
  await f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 });
  assert.equal(blocked, 1);
});
test('unknown terminal result, corrupt index, symlink, hardlink and missing receipt are held', async (t) => {
  for (const type of ['unknown', 'index', 'symlink', 'hardlink', 'receipt', 'orphan', 'corrupt-job']) {
    const f = await fixture(t);
    const id = f.ids[1],
      dir = path.join(f.dataDir, 'data', id);
    if (type === 'unknown') f.refs.jobs[1].state = 'failed';
    if (type === 'index') await fs.writeFile(path.join(dir, '.index.json'), '{}');
    if (type === 'symlink') await fs.symlink(path.join(f.dataDir, 'blobs/source'), path.join(dir, 'link'));
    if (type === 'hardlink') await fs.link(path.join(f.dataDir, 'blobs/source'), path.join(dir, 'link'));
    if (type === 'receipt') await fs.rm(path.join(f.dataDir, 'jobs', `${f.refs.jobs[1].id}.generated.json`));
    if (type === 'orphan') await fs.writeFile(path.join(f.dataDir, 'jobs', 'orphan.spec.json'), '{}');
    if (type === 'corrupt-job') await fs.writeFile(path.join(f.dataDir, 'jobs', 'junknown.json'), '{');
    const plan = await f.storage.plan();
    assert.equal(plan.entries.find((e) => e.id === id).action, 'hold', type);
  }
});
test('durable receipts reconcile crashes before/after rename and restore', async (t) => {
  for (const point of ['prepared', 'renamed', 'restoring', 'restored']) {
    const f = await fixture(t);
    const plan = await f.storage.plan();
    f.fault(async (stage) => {
      if (stage === point) throw Error('сбой');
    });
    let receipt;
    if (['prepared', 'renamed'].includes(point))
      await assert.rejects(f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 }), /сбой/);
    else {
      receipt = await f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 });
      await assert.rejects(f.storage.recover({ operation: receipt.operation, restore: true }), /сбой/);
    }
    const operation = receipt?.operation ?? (await fs.readdir(path.join(f.dataDir, 'generated-retention')))[0];
    f.fault(async () => {});
    const restarted = await f.open();
    const recovered = await restarted.recover({ operation, restore: true });
    assert.equal(recovered.state, 'restored', point);
    await fs.stat(path.join(f.dataDir, 'data', candidate(plan)));
  }
});
test('purge fails closed on health failure and new pins during API acceptance', async (t) => {
  for (const type of ['health', 'pin']) {
    const f = await fixture(t);
    const plan = await f.storage.plan(),
      id = candidate(plan);
    const receipt = await f.storage.quarantine({ id, planSha256: plan.sha256 });
    const storage = await f.open({
      acceptance: async () => {
        if (type === 'health') return { ok: false };
        await durableJson(path.join(f.dataDir, 'generated-retention-policy.json'), {
          version: 1,
          pinned: [id],
          inputs: [],
        });
        return { ok: true };
      },
    });
    await assert.rejects(
      storage.purge({
        operation: receipt.operation,
        receiptSha256: receipt.sha256,
        confirm: 'PURGE_GENERATED_OUTPUT',
      }),
    );
    await fs.stat(path.join(f.dataDir, 'generated-retention', receipt.operation, 'output'));
  }
});
test('partial purge resumes only original subset; unknown files prevent recursive deletion', async (t) => {
  for (const unknown of [false, true]) {
    const f = await fixture(t);
    const plan = await f.storage.plan();
    let receipt = await f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 });
    f.fault(async (point) => {
      if (point === 'purging') {
        const output = path.join(f.dataDir, 'generated-retention', receipt.operation, 'output');
        await fs.rm(path.join(output, 'payload.json'));
        if (unknown) await fs.writeFile(path.join(output, 'unknown'), 'новый файл');
        throw Error('сбой');
      }
    });
    await assert.rejects(
      f.storage.purge({
        operation: receipt.operation,
        receiptSha256: receipt.sha256,
        confirm: 'PURGE_GENERATED_OUTPUT',
      }),
      /сбой/,
    );
    f.fault(async () => {});
    receipt = await f.storage.recover({ operation: receipt.operation });
    await assert.rejects(f.storage.recover({ operation: receipt.operation, restore: true }), /Частичный purge/);
    const purge = () =>
      f.storage.purge({
        operation: receipt.operation,
        receiptSha256: receipt.sha256,
        confirm: 'PURGE_GENERATED_OUTPUT',
      });
    if (unknown) await assert.rejects(purge(), /Неизвестный/);
    else assert.equal((await purge()).state, 'purged');
  }
});
test('receipt tampering and restore overwrite are refused', async (t) => {
  const f = await fixture(t);
  const plan = await f.storage.plan(),
    id = candidate(plan);
  const receipt = await f.storage.quarantine({ id, planSha256: plan.sha256 });
  await fs.mkdir(path.join(f.dataDir, 'data', id));
  await assert.rejects(f.storage.recover({ operation: receipt.operation, restore: true }), /Оба пути/);
  await fs.rmdir(path.join(f.dataDir, 'data', id));
  const file = path.join(f.dataDir, 'generated-retention', receipt.operation, 'receipt.json');
  const changed = await json(file);
  changed.id = f.ids[6];
  await durableJson(file, changed);
  await assert.rejects(f.storage.recover({ operation: receipt.operation }), /Хеш/);
});

test('real Pack API preserves current/rollback and source GET through quarantine and separately confirmed purge', async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { fileURLToPath } = await import('node:url');
  const { openKeys } = await import('../pack-server/lib/keys.mjs');
  const f = await fixture(t, { largeCurrent: true });
  await durableJson(path.join(f.dataDir, 'channels.json'), {
    current: f.refs.current,
    history: f.refs.history,
  });
  const admin = await openKeys(f.dataDir).add('Приёмка', 'admin', 'test');
  const player = await openKeys(f.dataDir).add('Игрок', 'player', 'test');
  const preload = path.join(f.dataDir, 'observe-reader.mjs');
  const marker = path.join(f.dataDir, 'reader-closed');
  await fs.writeFile(
    preload,
    `import fs from 'node:fs';
    const original = fs.createReadStream;
    fs.createReadStream = function(file, ...args) {
      const stream = original.call(this, file, ...args);
      if (String(file).endsWith('/${f.refs.current}/payload.json')) {
        const destroy = stream._destroy;
        stream._destroy = function(error, callback) {
          destroy.call(this, error, err => {
            fs.writeFileSync(${JSON.stringify(marker)}, 'closed');
            setTimeout(() => callback(err), 400);
          });
        };
      }
      return stream;
    };`,
  );
  const child = spawn(
    process.execPath,
    ['--import', preload, fileURLToPath(new URL('../pack-server/server.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        DATA_DIR: f.dataDir,
        REPO_DIR: f.dataDir,
        AUTO_BUILD: 'off',
        GENERATED_RETENTION_ENABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let errors = '';
  child.stderr.on('data', (c) => {
    errors += c;
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  let base = '',
    log = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    log += chunk;
    base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (base) {
      child.stdout.resume();
      break;
    }
  }
  assert.ok(base, errors);
  const post = (action, body = {}, token = admin.key) =>
    fetch(`${base}/admin/generated-retention/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  assert.equal((await post('plan', {}, player.key)).status, 403);
  // Настоящий HTTP запрос принят, но body ещё не завершён: GC обязан видеть lease.
  const { request } = await import('node:http');
  const { setTimeout: delay } = await import('node:timers/promises');
  const body = JSON.stringify({ id: f.refs.current });
  let resolveActivation;
  const activated = new Promise((resolve) => {
    resolveActivation = resolve;
  });
  const pending = request(
    base + '/pack/current',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.key}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    },
    (response) => {
      response.resume();
      response.on('end', () => resolveActivation(response.statusCode));
    },
  );
  pending.write(body.slice(0, -1));
  t.after(() => pending.destroy());
  let activeLease = false;
  for (let i = 0; i < 30; i++) {
    const health = await (await fetch(base + '/health')).json();
    if (health.generatedRetention.leases.some((label) => label.includes('/pack/current'))) {
      activeLease = true;
      break;
    }
    await delay(10);
  }
  assert.ok(activeLease, 'activation request acquired lease before body read');
  assert.equal((await post('plan')).status, 409);
  pending.end(body.slice(-1));
  assert.equal(await activated, 200);
  // Медленный close моделирует fd, ещё занятый после обрыва ответа; lease остаётся до close reader.
  await new Promise((resolve, reject) => {
    const download = request(
      base + `/data/${f.refs.current}/payload.json`,
      {
        headers: { Authorization: `Bearer ${player.key}` },
      },
      (response) =>
        response.once('data', () => {
          response.destroy();
          resolve();
        }),
    );
    download.on('error', reject);
    download.end();
  });
  let readerClosed = false;
  for (let i = 0; i < 100; i++) {
    if (await fs.stat(marker).catch(() => null)) {
      readerClosed = true;
      break;
    }
    await delay(10);
  }
  assert.ok(readerClosed, 'aborted response closes its file reader');
  assert.equal((await post('plan')).status, 409, 'GC waits for the reader close callback');
  let released = false;
  for (let i = 0; i < 100; i++) {
    const health = await (await fetch(base + '/health')).json();
    if (!health.generatedRetention.leases.some((label) => label.includes('/data/'))) {
      released = true;
      break;
    }
    await delay(10);
  }
  assert.ok(released, 'reader lease is released after close');
  const planned = await post('plan');
  assert.equal(planned.status, 200);
  const plan = await planned.json(),
    id = candidate(plan);
  const response = await post('quarantine', { id, planSha256: plan.sha256 });
  assert.equal(response.status, 200, await response.clone().text());
  const receipt = await response.json();
  const get = (url) => fetch(base + url, { headers: { Authorization: `Bearer ${player.key}` } });
  assert.equal((await get(`/data/${id}/payload.json`)).status, 404);
  assert.equal((await get(`/pack/snapshots/${id}`)).status, 200);
  const purge = await post('purge', {
    operation: receipt.operation,
    receiptSha256: receipt.sha256,
    confirm: 'PURGE_GENERATED_OUTPUT',
  });
  assert.equal(purge.status, 200, await purge.clone().text());
  const purged = await purge.json();
  assert.equal(purged.acceptance.ok, true);
  assert.deepEqual(
    purged.acceptance.checks.map((c) => c.id),
    [f.ids[6], f.ids[0]],
  );
  assert.ok(purged.bytesReclaimed > 0);
  for (const protectedId of [f.ids[6], f.ids[0]]) {
    const response = await get(`/data/${protectedId}/payload.json`);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  assert.equal((await get('/health')).status, 200);
});

test('lost purge completion resumes from durable intent without treating absence as an unknown outcome', async (t) => {
  const f = await fixture(t);
  const plan = await f.storage.plan();
  let receipt = await f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 });
  f.fault(async (point) => {
    if (point === 'purged') throw Error('потерянный ответ');
  });
  await assert.rejects(
    f.storage.purge({ operation: receipt.operation, receiptSha256: receipt.sha256, confirm: 'PURGE_GENERATED_OUTPUT' }),
    /потерянный/,
  );
  f.fault(async () => {});
  const restarted = await f.open();
  receipt = await restarted.recover({ operation: receipt.operation });
  assert.equal(receipt.state, 'purging');
  const result = await restarted.purge({
    operation: receipt.operation,
    receiptSha256: receipt.sha256,
    confirm: 'PURGE_GENERATED_OUTPUT',
  });
  assert.equal(result.state, 'purged');
  assert.equal(result.bytesReclaimed, receipt.allocatedBytes);
});
test('changed quarantine during acceptance and another filesystem fail closed', async (t) => {
  const { inspectGeneratedTree } = await import('../pack-server/lib/generated-evidence.mjs');
  const f = await fixture(t);
  const plan = await f.storage.plan();
  const receipt = await f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 });
  const output = path.join(f.dataDir, 'generated-retention', receipt.operation, 'output');
  await assert.rejects(inspectGeneratedTree(output, (await fs.lstat(output)).dev + 1), /FS/);
  const storage = await f.open({
    acceptance: async () => {
      await fs.writeFile(path.join(output, 'payload.json'), 'изменено вне gate');
      return { ok: true };
    },
  });
  await assert.rejects(
    storage.purge({ operation: receipt.operation, receiptSha256: receipt.sha256, confirm: 'PURGE_GENERATED_OUTPUT' }),
    /изменился/,
  );
  await fs.stat(output);
});

test('unknown quarantine receipt blocks purge before and during acceptance', async (t) => {
  for (const duringAcceptance of [false, true]) {
    const f = await fixture(t);
    const plan = await f.storage.plan();
    const receipt = await f.storage.quarantine({ id: candidate(plan), planSha256: plan.sha256 });
    const corrupt = async () => {
      await fs.mkdir(path.join(f.dataDir, 'generated-retention', 'unknown'), { mode: 0o700 });
    };
    if (!duringAcceptance) await corrupt();
    const storage = duringAcceptance
      ? await f.open({
          acceptance: async () => {
            await corrupt();
            return { ok: true };
          },
        })
      : f.storage;
    await assert.rejects(
      storage.purge({ operation: receipt.operation, receiptSha256: receipt.sha256, confirm: 'PURGE_GENERATED_OUTPUT' }),
      /Неизвестные операции/,
    );
    await fs.stat(path.join(f.dataDir, 'generated-retention', receipt.operation, 'output', 'payload.json'));
  }
});
