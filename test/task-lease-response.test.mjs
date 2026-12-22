import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

for (const mode of ['legacy', 'closed'])
  test(
    mode + ' — Pack возвращает записанную карточку для каждого шага аренды без повторного POST',
    { timeout: 15000 },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'pack-lease-'));
      const keys = ['admin', 'worker'].map((role) => ({
        id: role,
        role,
        name: role,
        hash: createHash('sha256')
          .update('test-' + role)
          .digest('hex'),
      }));
      writeFileSync(join(dir, 'keys.json'), JSON.stringify(keys));
      const child = spawn(process.execPath, ['server.mjs'], {
        cwd: new URL('../pack-server/', import.meta.url),
        env: {
          DATA_DIR: dir,
          HOST: '127.0.0.1',
          PORT: '0',
          REPO_DIR: dir,
          REPO_MANAGED: '0',
          AUTO_BUILD: 'off',
          PACK_OCW_LEGACY_MODE: mode,
        },
      });
      let db;
      t.after(async () => {
        if (child.exitCode === null) {
          child.kill();
          await once(child, 'exit');
        }
        db?.close();
        rmSync(dir, { recursive: true, force: true });
      });
      let origin,
        log = '';
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        log += chunk;
        origin = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (origin) {
          child.stdout.resume();
          break;
        }
      }
      assert.ok(origin);
      if (mode === 'closed') {
        const closed = await fetch(origin + '/dev/worker', { headers: { Authorization: 'Bearer test-admin' } });
        assert.equal(closed.status, 409);
        assert.equal((await closed.json()).code, 'OCW_LEGACY_CLOSED');
      }
      db = new DatabaseSync(join(dir, 'dev.db'), { readOnly: true });
      async function request(path, status, body, role = 'admin') {
        const res = await fetch(origin + '/dev/tasks' + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer test-' + role, 'Content-Type': 'application/json' },
          ...(body && { body: JSON.stringify(body) }),
        });
        const reply = await res.json();
        assert.equal(res.status, status, path + ' ' + JSON.stringify(reply));
        return reply;
      }
      const { task } = await request('', 201, { title: 'Проверка аренды', workerMayTake: true });
      const path = '/' + task.id,
        claimId = randomUUID();
      const persisted = () =>
        db.prepare('select status,rev,claim_id,claim_ttl,claim_expires_at,assignee from tasks where id=?').get(task.id);
      const initial = persisted();
      await request(path + '/claim', 403, { claimId }, 'worker');
      assert.deepEqual(persisted(), initial);
      for (const [index, action] of ['claim', 'heartbeat', 'release'].entries()) {
        const baseRev = task.rev + index;
        const before = await request(path, 200);
        if (index) {
          await request(path + '/' + action, 403, { claimId: randomUUID(), baseRev });
          assert.deepEqual(await request(path, 200), before);
        }
        const ttl = [60000, 120000, null][index];
        const result = await request(path + '/' + action, index ? 200 : 201, {
          claimId,
          baseRev,
          ...(ttl && { claimTtl: ttl }),
        });
        assert.deepEqual(result, await request(path, 200));
        assert.equal(result.noteCount, before.noteCount + 1);
        assert.equal(result.task.rev, baseRev + 1);
        assert.equal(result.task.id, task.id);
        assert.equal(result.task.status, ttl ? 'doing' : 'todo');
        assert.equal(result.task.claimId, ttl ? claimId : undefined);
        assert.equal(result.task.claimTtl, ttl);
        assert.equal(result.task.claimExpiresAt, ttl ? result.task.updatedAt + ttl : null);
        assert.deepEqual(
          { ...persisted() },
          {
            status: result.task.status,
            rev: result.task.rev,
            claim_id: ttl ? claimId : null,
            claim_ttl: ttl,
            claim_expires_at: result.task.claimExpiresAt,
            assignee: ttl ? 'admin' : null,
          },
        );
      }
    },
  );
