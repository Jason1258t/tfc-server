import { ordinaryTerminalVerifier } from '../pack-server/lib/ordinary-terminal-proof.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDev } from '../pack-server/lib/dev.mjs';

const controller = Object.freeze({
  via: 'key',
  role: 'worker',
  name: 'ocworker',
  id: 'fixture-controller',
});
const operator = Object.freeze({
  via: 'key',
  role: 'admin',
  name: 'operator',
  id: 'fixture-operator',
});
const approved = Object.freeze({
  kind: 'accepted',
  safeTerminal: true,
  noCompetingClaim: true,
  deliverySatisfied: true,
});
const hasStatus =
  (...statuses) =>
  (error) =>
    statuses.includes(error.status);

async function fixture(t, options = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-reconciliation-fixture-'));
  let store = openDev(temp, options);
  t.after(async () => {
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  const call = (method, endpoint, body, who = operator) =>
    store.route(method, endpoint.split('/'), new URLSearchParams(), body, who).then(([, data]) => data);
  async function start({ checklist, note = 'Verified acceptance and delivery', exact = true } = {}) {
    const { task } = await call('POST', 'tasks', {
      title: 'fixture',
      project: 'fixture-docs',
      status: 'queued',
      checklist,
    });
    const claim = {
      id: randomUUID(),
      generation: task.queueGeneration,
      attempt: 1,
      claimIdentity: randomUUID(),
    };
    await call(
      'PUT',
      'worker',
      {
        waiting: [
          {
            devId: task.id,
            queueId: claim.id,
            queueGeneration: claim.generation,
            project: task.project,
          },
        ],
      },
      controller,
    );
    const { task: started } = await call(
      'POST',
      `tasks/${task.id}/start`,
      {
        branch: 'feat/fixture',
        queueClaim: exact ? claim : { id: claim.id, generation: claim.generation },
      },
      controller,
    );
    await call('PUT', 'worker', { currentByExecutor: { main: null, freellmapi: null }, waiting: [] }, controller);
    if (note) await call('POST', `tasks/${task.id}/notes`, { text: note, kind: 'report' }, controller);
    const seal = () => ({
      completionId: randomUUID(),
      queueId: claim.id,
      baseRev: started.rev,
      generation: claim.generation,
      attempt: claim.attempt,
      claimIdentity: claim.claimIdentity,
      fence: store.attemptReconciliation.fence(task.id, controller, claim.claimIdentity),
    });
    return {
      id: task.id,
      seal,
      receipt: () =>
        store
          .route(
            'GET',
            ['tasks', String(task.id), 'start-receipt'],
            new URLSearchParams({ claimIdentity: claim.claimIdentity }),
            null,
            controller,
          )
          .then(([, data]) => data.startReceipt),
      claim,
      get: () => call('GET', `tasks/${task.id}`),
    };
  }
  return {
    call,
    start,
    temp,
    get api() {
      return store.attemptReconciliation;
    },
    reopen() {
      store.close();
      store = openDev(temp, options);
    },
  };
}

test('reconciliation is disabled by default: no table or HTTP path', async (t) => {
  const f = await fixture(t);
  assert.equal(f.api, null);
  const started = await f.start();
  await assert.rejects(f.call('POST', `tasks/${started.id}/reconcile-attempt`, {}, controller), hasStatus(404));
  const db = new DatabaseSync(path.join(f.temp, 'dev.db'), { readOnly: true });
  assert.equal(db.prepare("select count(*) n from sqlite_master where name='worker_reconcile_receipt'").get().n, 0);
  db.close();
});

test('one accepted CAS receipt survives duplicate retries, restart and subsequent manual edit', async (t) => {
  let verifications = 0;
  const f = await fixture(t, {
    verifyReconciliationAuthority: (x) => {
      verifications++;
      return { ...approved, reportId: x.reportId };
    },
  });
  const s = await f.start();
  const intent = s.seal();
  const receipt = f.api.reconcile(s.id, controller, intent);
  assert.equal(receipt.status, 'review');
  assert.equal((await s.get()).task.status, 'review');
  f.reopen();
  await f.call('PATCH', `tasks/${s.id}`, {
    baseRev: receipt.committedRev,
    status: 'todo',
  });
  assert.deepEqual(f.api.read(s.id, controller, intent.completionId), receipt);
  assert.deepEqual(f.api.reconcile(s.id, controller, intent), receipt);
  assert.equal(verifications, 1);
  assert.equal((await s.get()).task.status, 'todo');
  assert.throws(() => f.api.reconcile(s.id, controller, { ...intent, attempt: 2 }), hasStatus(409));
  assert.throws(
    () =>
      f.api.reconcile(s.id, controller, {
        ...intent,
        completionId: randomUUID(),
      }),
    hasStatus(409),
  );
  assert.throws(() => f.api.read(s.id, { ...controller, id: 'other' }, intent.completionId), hasStatus(404));
  assert.equal((await s.get()).notes.filter((n) => n.text === 'doing → review').length, 1);
});

test('stale status, checklist, report and principal fences hold; no ordinary result is release authority', async (t) => {
  let terminal = null;
  const f = await fixture(t, {
    verifyReconciliationAuthority: (x) => terminal && { ...terminal, reportId: x.reportId },
  });
  const s = await f.start({ checklist: ['accepted'] });
  const before = s.seal();
  await f.call('POST', `tasks/${s.id}/checks`, { done: [1] });
  assert.equal((await s.get()).task.rev, before.baseRev);
  terminal = approved;
  assert.throws(() => f.api.reconcile(s.id, controller, before), hasStatus(409));
  const beforeReport = s.seal();
  await f.call('POST', `tasks/${s.id}/notes`, { text: 'Manual note' });
  assert.equal((await s.get()).task.rev, before.baseRev);
  assert.throws(() => f.api.reconcile(s.id, controller, beforeReport), hasStatus(409));
  const beforeStatus = s.seal();
  assert.throws(
    () => f.api.reconcile(s.id, { ...controller, id: 'same-name-other-principal' }, beforeStatus),
    hasStatus(404),
  );
  terminal = { ...approved, deliverySatisfied: false };
  assert.throws(() => f.api.reconcile(s.id, controller, beforeStatus), hasStatus(409));
  await f.call('PATCH', `tasks/${s.id}`, {
    baseRev: beforeStatus.baseRev,
    status: 'todo',
  });
  assert.throws(() => f.api.reconcile(s.id, controller, beforeStatus), hasStatus(404));
  assert.equal((await s.get()).task.status, 'todo');
  const legacy = await f.start({ exact: false });
  assert.throws(() => legacy.seal(), hasStatus(404));
  const withoutReport = await f.start({ note: null });
  terminal = approved;
  assert.throws(() => f.api.reconcile(withoutReport.id, controller, withoutReport.seal()), hasStatus(409));
});

test('confirmed safe remainder releases only the exact old owner and never requeues', async (t) => {
  const f = await fixture(t, {
    verifyReconciliationAuthority: () => ({
      kind: 'releasable',
      safeTerminal: true,
      safeToReturn: true,
      noCompetingClaim: true,
    }),
  });
  const s = await f.start({ note: null, checklist: ['not done'] });
  const intent = s.seal();
  const receipt = f.api.reconcile(s.id, controller, intent);
  assert.equal(receipt.status, 'todo');
  const { task } = await s.get();
  assert.equal(task.assignee, null);
  assert.equal(task.queueGeneration, intent.generation);
  assert.equal(task.checklist[0].done, false);
});

test('competing publication and atomic receipt failure leave no partial change', async (t) => {
  const f = await fixture(t, {
    verifyReconciliationAuthority: (x) => ({
      ...approved,
      reportId: x.reportId,
    }),
  });
  const s = await f.start();
  const intent = s.seal();
  const active = {
    currentByExecutor: { main: null, freellmapi: { devId: s.id } },
    waiting: [],
  };
  const idle = {
    currentByExecutor: { main: null, freellmapi: null },
    waiting: [],
  };
  await f.call('PUT', 'worker', active, controller);
  assert.throws(() => f.api.reconcile(s.id, controller, intent), hasStatus(409));
  await f.call('PUT', 'worker', idle, {
    ...controller,
    id: 'another-publisher',
  });
  assert.throws(() => f.api.reconcile(s.id, controller, intent), hasStatus(409));
  await f.call('PUT', 'worker', idle, controller);
  const db = new DatabaseSync(path.join(f.temp, 'dev.db'));
  try {
    db.exec(`create trigger fixture_abort_receipt before insert on worker_reconcile_receipt
      begin select raise(abort, 'fixture write failure'); end`);
    assert.throws(() => f.api.reconcile(s.id, controller, intent), /fixture write failure/);
    const task = await s.get();
    assert.equal(task.task.status, 'doing');
    assert.equal(task.task.rev, intent.baseRev);
    assert.equal(task.notes.filter((n) => n.text === 'doing → review').length, 0);
    assert.throws(() => f.api.read(s.id, controller, intent.completionId), hasStatus(404));
    db.exec('drop trigger fixture_abort_receipt');
    assert.equal(f.api.reconcile(s.id, controller, intent).status, 'review');
  } finally {
    db.close();
  }
});

test('versioned routes require both explicit proof wiring and dedicated worker-role identity', async (t) => {
  const authorize = (who) => who.id === controller.id;
  const authority = () => null;
  const onlyPolicy = await fixture(t, { authorizeReconciliationController: authorize });
  const onlyProof = await fixture(t, { verifyReconciliationAuthority: authority });
  for (const f of [onlyPolicy, onlyProof])
    await assert.rejects(f.call('GET', 'worker/reconciliation-capability', null, controller), hasStatus(404));
  const f = await fixture(t, {
    authorizeReconciliationController: authorize,
    verifyReconciliationAuthority: authority,
  });
  assert.equal((await f.call('GET', 'worker/reconciliation-capability', null, controller)).reconciliation.version, 1);
  await assert.rejects(f.call('GET', 'worker/reconciliation-capability', null, operator), hasStatus(403));
  await assert.rejects(
    f.call('GET', 'worker/reconciliation-capability', null, { ...controller, role: 'admin' }),
    hasStatus(403),
  );
  await assert.rejects(
    f.call('POST', 'tasks/1/reconcile-start', { by: controller.name }, { ...controller, id: 'legacy-runner' }),
    hasStatus(403),
  );
  await assert.rejects(f.call('GET', 'worker/reconciliation-capability/extra', null, controller), hasStatus(404));
});

test('ordered enrollment is a durable fence even for a v1 connection opened before enrollment', async (t) => {
  const authorize = (who) => who.id === controller.id;
  const verify = ({ reportId }) => ({ ...approved, reportId });
  const f = await fixture(t, { authorizeReconciliationController: authorize, verifyReconciliationAuthority: verify });
  // This connection has already been opened with no control table, before v2 enrolls.
  const v2 = openDev(f.temp, {
    authorizeReconciliationController: authorize,
    authorizeReconciliationControl: authorize,
    verifyReconciliationAuthority: verify,
  });
  t.after(() => v2.close());
  const call = (method, endpoint, body = null) =>
    v2.route(method, endpoint.split('/'), new URLSearchParams(), body, controller).then(([, data]) => data);
  const { task } = await f.call('POST', 'tasks', { title: 'fixture', project: 'fixture', status: 'queued' });
  const claimIdentity = randomUUID();
  const queueId = randomUUID();
  await f.call(
    'PUT',
    'worker',
    {
      currentByExecutor: {
        main: {
          devId: task.id,
          queueId,
          project: task.project,
          queueGeneration: task.queueGeneration,
          trackerRev: task.rev,
          executorId: 'main',
          executionProfileId: 'fixture',
        },
        freellmapi: null,
      },
      waiting: [],
    },
    controller,
  );
  const { startReceipt } = await call('POST', `tasks/${task.id}/reconcile-start-ordered`, {
    branch: 'feat/fixture',
    baseRev: task.rev,
    executorId: 'main',
    profileId: 'fixture',
    queueClaim: { id: queueId, attempt: 1, claimIdentity, generation: task.queueGeneration },
  });
  await f.call('PUT', 'worker', { waiting: [], currentByExecutor: { main: null, freellmapi: null } }, controller);
  await f.call(
    'POST',
    `tasks/${task.id}/notes`,
    { text: 'separate verified fixture report', kind: 'report' },
    controller,
  );
  const binding = {
    queueId,
    claimIdentity,
    generation: task.queueGeneration,
    attempt: 1,
    baseRev: startReceipt.committedRev,
  };
  const b = {
    ...binding,
    completionId: randomUUID(),
    fence: v2.attemptReconciliation.fence(task.id, controller, claimIdentity),
  };
  await assert.rejects(call('POST', `tasks/${task.id}/reconcile-attempt-ordered`, b), hasStatus(409));
  const arm = await call('POST', `tasks/${task.id}/reconciliation-arm`, b);
  assert.equal(arm.control.state, 'armed');
  assert.deepEqual(await call('POST', `tasks/${task.id}/reconciliation-arm`, b), arm, 'no extension on arm replay');
  assert.throws(() => f.api.reconcile(task.id, controller, b), hasStatus(409));
  assert.equal((await call('POST', `tasks/${task.id}/reconciliation-revoke`, binding)).control.state, 'revoked');
  await assert.rejects(call('POST', `tasks/${task.id}/reconcile-attempt-ordered`, b), hasStatus(409));
  assert.equal((await f.call('GET', `tasks/${task.id}`)).task.status, 'doing');
});

async function ordinary(t, outcome = 'success') {
  const ledger = new Map();
  const observations = new Map();
  const f = await fixture(t, {
    verifyReconciliationAuthority: ordinaryTerminalVerifier(
      (id) => ledger.get(id),
      (id) => observations.get(id),
    ),
  });
  const s = await f.start();
  const intent = s.seal();
  const binding = {
    principal: controller.id,
    start: await s.receipt(),
    completionId: intent.completionId,
    fence: intent.fence,
    reportId: (await s.get()).notes.find((n) => n.kind === 'report').id,
  };
  const shared = { binding, outcome, invocation: randomUUID(), validUntil: Date.now() + 30000 };
  const record = { ...shared, released: true, exclusiveTerminal: true };
  const witness = {
    ...structuredClone(shared),
    noIrreversibleEffect: true,
    safeRemainder: outcome !== 'success',
    acceptance: outcome === 'success' ? 'verified' : 'incomplete',
    requiredDelivery: outcome === 'success' ? 'verified' : 'none-pending',
  };
  ledger.set(intent.completionId, record);
  observations.set(intent.completionId, witness);
  const write = () => f.api.reconcile(s.id, controller, intent);
  const read = () => f.api.read(s.id, controller, intent.completionId);
  return { f, s, intent, record, witness, observations, write, read };
}

for (const [outcome, status] of Object.entries({ success: 'review', partial: 'todo', failed: 'todo' }))
  test('Обычная попытка и потеря ответа — ' + outcome, async (t) => {
    const { f, s, intent, observations, write, read } = await ordinary(t, outcome);
    assert.throws(read, hasStatus(404));
    write();
    observations.clear();
    f.reopen();
    const receipt = read();
    assert.equal(receipt.status, status);
    assert.deepEqual(write(), receipt);
    const { task, notes } = await s.get();
    assert.equal(task.rev, intent.baseRev + 1);
    assert.equal(task.status, status);
    assert.equal(task.queueGeneration, intent.generation);
    if (status === 'todo') assert.equal(task.assignee, null);
    assert.equal(notes.filter((n) => n.text === 'doing → ' + status).length, 1);
  });

test('Отмена и неполные свидетельства оставляют карточку без изменений', async (t) => {
  for (const [outcome, change] of [
    ['cancelled', () => {}],
    ['failed', (x) => x.observations.clear()],
    ['partial', (x) => delete x.witness.noIrreversibleEffect],
    ['failed', (x) => (x.witness.safeRemainder = false)],
    ['success', (x) => (x.witness.requiredDelivery = 'blocked')],
    ['success', (x) => (x.witness.invocation = randomUUID())],
    ['success', (x) => (x.witness.validUntil = Date.now())],
    ['success', (x) => (x.record.exclusiveTerminal = false)],
    ['success', (x) => (x.record.released = false)],
    ['success', (x) => x.witness.binding.start.attempt++],
    ['success', (x) => x.record.binding.start.generation++],
    ['success', (x) => x.witness.binding.reportId++],
  ]) {
    const x = await ordinary(t, outcome);
    const before = await x.s.get();
    change(x);
    assert.throws(x.write, hasStatus(409));
    assert.throws(x.read, hasStatus(404));
    assert.deepEqual(await x.s.get(), before);
  }
});

test('Вторая SQLite-сессия между чтением и записью отменяет старое решение', async (t) => {
  for (const mutation of [
    "update tasks set assignee='other'",
    "update tasks set claim_id='external', claim_ttl=9999999999999",
    'update tasks set rev=rev+1',
    'update tasks set queue_generation=queue_generation+1',
    "update worker_start_receipt set identity='" + randomUUID() + "'",
  ]) {
    const x = await ordinary(t);
    const db = new DatabaseSync(path.join(x.f.temp, 'dev.db'));
    try {
      db.exec(mutation);
    } finally {
      db.close();
    }
    const before = await x.s.get();
    assert.throws(x.write, hasStatus(404, 409));
    assert.throws(x.read, hasStatus(404));
    assert.deepEqual(await x.s.get(), before);
  }
});
