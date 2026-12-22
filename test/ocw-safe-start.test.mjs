import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDev } from '../pack-server/lib/dev.mjs';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';

test('Повторная инициализация внешнего адаптера не обращается к трекеру', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  for (let i = 0; i < 2; i++) {
    const store = openTaskStoreTfc({ packBase: 'http://127.0.0.1:1', packToken: 'fixture' });
    assert.equal(await store.resetClaimsOnStart(), 0);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

for (const legacy of [false, true])
  test('Защита назначений, дополнительная колонка владельца ' + legacy, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'leases-'));
    const dev = openDev(dir);
    const db = new DatabaseSync(join(dir, 'dev.db'));
    t.after(() => {
      db.close();
      dev.close();
      rmSync(dir, { recursive: true, force: true });
    });
    if (legacy) db.exec('alter table tasks add column claim_holder text');
    const post = (path, b = {}) =>
      dev.route('POST', path.split('/'), new URLSearchParams(), b, {
        via: 'key',
        role: 'admin',
        name: 'test',
        id: 'test',
      });
    for (const title of ['ручная', 'активная', 'истекла']) {
      const [, { task }] = await post('tasks', { title });
      const lease = title === 'ручная' ? null : title;
      db.prepare("update tasks set status='doing', assignee='foreign', claim_id=?,claim_expires_at=? where id=?").run(
        lease,
        lease ? (title === 'истекла' ? 1 : Date.now() + 60000) : null,
        task.id,
      );
    }
    const rows = () => db.prepare('select status,rev,assignee,claim_id from tasks order by id').all();
    const before = rows();
    await assert.rejects(post('claims/reset'), (e) => e.status === 404);
    assert.deepEqual(rows(), before);
    const replies = await Promise.all([post('claims/expire'), post('claims/expire')]);
    assert.deepEqual(
      replies.flatMap(([, r]) => r.claims),
      [{ id: 3, claimId: 'истекла', claimHolder: 'foreign' }],
    );
    assert.deepEqual(rows().slice(0, 2), before.slice(0, 2));
    assert.equal(rows()[2].status, 'todo');
    assert.equal(rows()[2].rev, before[2].rev + 1);
  });

test('Два запуска OCW с внешним трекером выполняют только чтение', async (t) => {
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const dir = mkdtempSync(join(tmpdir(), 'startup-'));
  const requests = [];
  const tracker = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.end(JSON.stringify({ tasks: [] }));
  });
  tracker.listen(0, '127.0.0.1');
  await once(tracker, 'listening');
  t.after(() => {
    tracker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: new URL('../ocw-server/', import.meta.url),
      env: {
        OCW_PORT: '0',
        OCW_DATA_DIR: dir,
        OCW_TASKS_ADAPTER: 'tfc',
        OCW_PACK_BASE: 'http://127.0.0.1:' + tracker.address().port,
        OCW_PACK_TOKEN: 'test',
      },
    });
    const exit = once(child, 'exit');
    let log = '';
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(log)), 5000);
        exit.then(() => {
          clearTimeout(timer);
          reject(new Error(log));
        });
        child.stderr.on('data', (data) => {
          log += data;
        });
        child.stdout.on('data', (data) => {
          log += data;
          if (log.includes('OCW сервер:')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      child.kill();
      await exit;
    }
  }
  assert.deepEqual(requests, ['GET /dev/tasks?limit=1', 'GET /dev/tasks?limit=1']);
});
