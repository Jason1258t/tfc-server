import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { openDev } from '../pack-server/lib/dev.mjs';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';

test('canonical TFC references remain source-namespaced; exact projects and blockers survive adapter reads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'task-route-'));
  const dev = openDev(dir);
  const admin = { via: 'key', role: 'admin', id: 'fixture', name: 'fixture' };
  const make = async (project) => {
    const [, result] = await dev.route(
      'POST',
      ['tasks'],
      new URLSearchParams(),
      { title: 'fixture task', ...(project && { project }), status: 'queued', ...(project === 'repo-one' && { checklist: [{text:'Verify result',done:false}] }) },
      admin,
    );
    return result.task.id;
  };
  const a = await make('repo-one');
  const b = await make('repo-two');
  const c = await make(null);
  const db = new DatabaseSync(join(dir, 'dev.db'));
  db.prepare("insert into links(source,target,kind,author,created_at) values(?,?,'blocks','test',1)").run('#' + a, '#' + b);
  db.close();
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests++;
    try {
      assert.equal(req.method, 'GET');
      const url = new URL(req.url, 'http://127.0.0.1');
      const [status, value] = await dev.route(
        req.method,
        url.pathname.split('/').filter(Boolean).slice(1),
        url.searchParams,
        null,
        admin,
      );
      res.writeHead(status).end(JSON.stringify(value));
    } catch (e) {
      res.writeHead(e.status || 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    dev.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = openTaskStoreTfc({ packBase: 'http://127.0.0.1:' + server.address().port, packToken: 'fixture' });
  const rows = await store.listTasks({ state: 'queued', sort: 'queued_at' });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((x) => [x.id, x.project]), [
    ['tfc:pack/pack:' + a, 'repo-one'],
    ['tfc:pack/pack:' + b, 'repo-two'],
    ['tfc:pack/pack:' + c, null],
  ]);
  assert.equal(requests, 1, 'queue checklist comes from the same authoritative list row');
  assert.deepEqual(rows[0].checklist, [{id:'0',text:'Verify result',done:false,order:0}]);
  assert.deepEqual((await store.getTask(rows[0].id)).checklist, rows[0].checklist);
  assert.deepEqual(rows[1].checklist, []);
  assert.deepEqual(rows[2].checklist, []);
  assert.equal(rows[0].blockedReason, undefined);
  assert.match(rows[1].blockedReason, new RegExp('#' + a));
  assert.equal((await store.getTask(rows[1].id)).blockedReason, rows[1].blockedReason);
  assert.equal((await store.getTask(rows[2].id)).project, null);
  const count = requests;
  for (const bad of ['tfc:pack/repo-two:' + b, 'tfc:other/pack:' + b, 'tfc:pack/pack:#' + b, 'tfc:pack/pack:0' + b])
    assert.equal(await store.getTask(bad), null);
  assert.equal(requests, count, 'noncanonical reads never reach Pack');
});
