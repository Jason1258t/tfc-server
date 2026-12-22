import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDev } from '../pack-server/lib/dev.mjs';

const admin = { via: 'key', role: 'admin', name: 'operator', id: 'fixture-admin' };
const worker = { via: 'key', role: 'worker', name: 'ocworker', id: 'controller' };
const authorized = (who) => who.id === worker.id;
const options = {
  ordinaryLaunchControl: true,
  authorizeReconciliationControl: authorized,
  authorizeReconciliationController: authorized,
  verifyReconciliationAuthority: () => null,
};
const legacy = process.env.OCW_LEGACY_PACK;
for (const order of ['legacy-first', 'reserved', 'consumed']) {
  test(
    'Писатель Pack 5cd311c и резерв v3 — ' + order,
    { skip: !legacy && 'Нужен OCW_LEGACY_PACK из архива 5cd311c' },
    async (t) => {
      const { openDev: openLegacy } = await import(legacy);
      const dir = mkdtempSync(join(tmpdir(), 'pack-owner-'));
      const connections = [];
      t.after(() => {
        for (const connection of connections.reverse()) connection.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const keep = (connection) => {
        connections.push(connection);
        return connection;
      };
      // Старое соединение до создания таблицы и до компиляции запросов нового Pack.
      const old = keep(openLegacy(dir));
      const post = async (pack, path, body, who = admin) =>
        (await pack.route('POST', path.split('/'), new URLSearchParams(), body, who))[1];
      const { task } = await post(old, 'tasks', { title: 'local', project: 'fixture-docs', status: 'queued' });
      const current = keep(openDev(dir, options));
      const db = keep(new DatabaseSync(join(dir, 'dev.db')));
      const endpoint = 'tasks/' + task.id + '/';
      const takeover = (pack) => post(pack, endpoint + 'start', { takeover: true, branch: 'feat/other' });
      const claimIdentity = randomUUID(),
        invocation = randomUUID();
      const queueClaim = { id: randomUUID(), generation: task.queueGeneration, attempt: 1, claimIdentity };
      const start = {
        invocation,
        queueClaim,
        baseRev: task.rev,
        executorId: 'freellmapi',
        profileId: 'ordinary-local-code-v1',
        branch: 'feat/fixture',
      };
      const selected = {
        devId: task.id,
        project: task.project,
        queueId: queueClaim.id,
        queueGeneration: task.queueGeneration,
        trackerRev: task.rev,
        executorId: start.executorId,
        executionProfileId: start.profileId,
        attempt: { number: 1 },
      };
      await current.route(
        'PUT',
        ['worker'],
        new URLSearchParams(),
        {
          current: selected,
          currentByExecutor: { main: null, freellmapi: selected },
          waiting: [],
          activeByProvider: { freellmapi: { ...selected, provider: 'freellmapi', status: 'running' } },
          instances: [{ id: 'freellmapi', current: { devId: task.id, queueId: queueClaim.id } }],
        },
        worker,
      );
      const reserve = () => post(current, endpoint + 'reconcile-start-exclusive', start, worker);
      if (order === 'legacy-first') {
        await takeover(old);
        await assert.rejects(reserve(), { status: 409 });
        assert.equal(current.getTask(task.id).branch, 'feat/other');
        assert.equal(db.prepare('select count(*) n from ordinary_launch').get().n, 0);
        return;
      }
      const { startReceipt } = await reserve();
      if (order === 'consumed')
        await post(current, endpoint + 'reconcile-launch', { invocation, claimIdentity }, worker);
      const snapshot = () =>
        ['tasks', 'notes', 'ordinary_launch', 'worker_start_receipt'].map((name) =>
          db.prepare('select * from ' + name).all(),
        );
      const before = snapshot();
      if (order === 'consumed') {
        // База предыдущего выпуска v3 без триггеров. При откате флаг выключен.
        db.exec('drop trigger ordinary_launch_guard_owner; drop trigger ordinary_launch_guard_delete');
        keep(openDev(dir));
      }
      const reopened = keep(openLegacy(dir));
      for (const writer of [old, reopened]) {
        assert.deepEqual(writer.getTask(task.id), current.getTask(task.id));
        await assert.rejects(takeover(writer), /OCW_ACTIVE_LAUNCH/);
        await assert.rejects(post(writer, endpoint + 'requeue', {}), /OCW_ACTIVE_LAUNCH/);
        await assert.rejects(
          writer.route('PATCH', ['tasks', String(task.id)], new URLSearchParams(), { assignee: 'other' }, admin),
          /OCW_ACTIVE_LAUNCH/,
        );
        await assert.rejects(
          writer.route(
            'DELETE',
            ['tasks', String(task.id)],
            new URLSearchParams({ baseRev: String(startReceipt.committedRev) }),
            {},
            admin,
          ),
          /OCW_ACTIVE_LAUNCH/,
        );
        assert.deepEqual(snapshot(), before);
      }
      await assert.rejects(takeover(current), { status: 409 });
      await assert.rejects(post(current, endpoint + 'requeue', {}), { status: 409 });
      assert.deepEqual(snapshot(), before);
      const control = await post(
        current,
        endpoint + 'reconciliation-revoke',
        {
          claimIdentity,
          baseRev: startReceipt.committedRev,
          attempt: 1,
          generation: queueClaim.generation,
          queueId: queueClaim.id,
        },
        worker,
      );
      if (order === 'reserved') {
        assert.equal(control.control.launch.state, 'unused');
        assert.equal((await takeover(old)).task.branch, 'feat/other');
      } else {
        assert.equal(control.control.state, 'stop-pending');
        await assert.rejects(takeover(old), /OCW_ACTIVE_LAUNCH/);
      }
    },
  );
}
