import { exerciseWrittenClosureHttp } from './authority-closure-http-check.mjs';
import { exerciseWrittenClosure } from './authority-closure-check.mjs';
import { exerciseAuthorityReceipt } from './authority-receipt-check.mjs';
import { admittedStart } from '../pack-server/lib/task-admission.mjs';
import { openOrdinaryLaunch } from '../pack-server/lib/ordinary-launch.mjs';
import { admissionPair } from '../pack-server/lib/admission-pair.mjs';
import { observer } from './admission-observer.mjs';
import { startAdmission } from '../ocw-server/lib/start-admission.mjs';
import { reconciliationOperation } from '../ocw-server/lib/task-reconciliation.mjs';
import { openOrdinaryCheck } from '../pack-server/lib/ordinary-check-approval.mjs';
import { test as nodeTest } from 'node:test';
import {
  compositionRequested,
  compositionClosureKind,
  compositionControllerKey,
  serveAuthorityComposition,
  COMPOSITION_CASE,
} from './task-authority-composition.mjs';
const compositionMode = compositionRequested();
const test = (name, ...args) => {
  if (!compositionMode || name === COMPOSITION_CASE) return nodeTest(name, ...args);
};
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openOrdinaryEvidence } from '../pack-server/lib/ordinary-evidence-ledger.mjs';
import { openAdmissionHttp, ADMISSION_HEADER } from '../pack-server/lib/admission-http.mjs';
import { writeFileSync } from 'node:fs';
import { openDev } from '../pack-server/lib/dev.mjs';

const controller = { via: 'key', role: 'worker', name: 'ocworker', id: 'local-controller' };
const admin = { via: 'key', role: 'admin', name: 'operator', id: 'fixture-admin' };
const authorized = (who) => who.id === controller.id;
const options = {
  ordinaryLaunchControl: true,
  authorizeReconciliationControl: authorized,
  authorizeReconciliationController: authorized,
  verifyReconciliationAuthority: () => null,
};
const conflict = { status: 409 };

for (const mode of ['unused', 'early', 'current', 'unknown'])
  test('Общий допуск Pack, разрешение использовано — ' + mode, async (t) => {
    const consumed = mode === 'early' || mode === 'current';
    const dir = await mkdtemp(join(tmpdir(), 'pack-launch-'));
    const old = openDev(dir);
    const peer = openDev(dir, { ...options, ordinaryLaunchControl: false });
    t.after(() => peer.close());
    let current = openDev(dir, options);
    t.after(async () => {
      old.close();
      current.close();
      await rm(dir, { recursive: true, force: true });
    });
    const post = (path, b, who = controller, db = current) =>
      db.route('POST', path.split('/'), new URLSearchParams(), b, who).then(([, data]) => data);
    const { task } = await post('tasks', { title: 'local', project: 'fixture-docs', status: 'queued' }, admin);
    const endpoint = 'tasks/' + task.id + '/';
    const invocation = randomUUID(),
      claimIdentity = randomUUID();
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
    const slots = { main: null, freellmapi: selected };
    const publish = (extra = {}) =>
      current.route(
        'PUT',
        ['worker'],
        new URLSearchParams(),
        {
          current: selected,
          currentByExecutor: slots,
          waiting: [],
          activeByProvider: { freellmapi: { ...selected, provider: 'freellmapi', status: 'running' } },
          instances: [{ id: 'freellmapi', current: { devId: task.id, queueId: queueClaim.id } }],
          ...extra,
        },
        controller,
      );
    const rival = { ...selected, queueId: randomUUID() };
    const conflicts = [
      { current: rival },
      { currentByExecutor: { ...slots, another: rival } },
      { current: { ...selected, attempt: { number: 2 } } },
      { activeByProvider: { nvidia: rival } },
      { instances: [{ id: 'other', current: rival }] },
      { waiting: [rival] },
      { instances: [{ id: 'freellmapi', current: { ...selected, queueGeneration: 99, attempt: { number: 2 } } }] },
      ...[
        { generation: 99 },
        { queueGeneration: 99 },
        { attempt: { number: 2 } },
        { project: 'wrong' },
        { executorId: 'main' },
        { trackerRev: 97 },
        { claimIdentity: randomUUID() },
      ].map((change) => ({ activeByProvider: { freellmapi: { ...selected, ...change } } })),
    ];
    for (const bad of conflicts) {
      await publish(bad);
      await assert.rejects(post(endpoint + 'reconcile-start-exclusive', start), conflict);
    }
    await publish();
    await assert.rejects(post(endpoint + 'reconcile-start-exclusive', { ...start, invocation: 'invalid' }), conflict);
    const { startReceipt } = await post(endpoint + 'reconcile-start-exclusive', start);
    const launch = () => post(endpoint + 'reconcile-launch', { invocation, claimIdentity });
    await assert.rejects(post(endpoint + 'reconcile-launch', { invocation: randomUUID(), claimIdentity }), conflict);
    await assert.rejects(
      post(endpoint + 'reconcile-launch', { invocation, claimIdentity }, { ...controller, id: 'other' }),
      { status: 403 },
    );
    for (const bad of conflicts) {
      await publish(bad);
      await assert.rejects(launch(), conflict);
    }
    await publish();
    if (consumed) {
      assert.deepEqual((await launch()).launch, { invocation, claimIdentity });
      current.close();
      current = openDev(dir, options);
      await assert.rejects(launch(), conflict);
    }
    await assert.rejects(post(endpoint + 'start', { queueClaim }, controller, old), conflict);
    const db = new DatabaseSync(join(dir, 'dev.db'));
    t.after(() => db.close());
    const a = generateKeyPairSync('ed25519'),
      b = generateKeyPairSync('ed25519');
    const ledger = openOrdinaryEvidence(db, { controller: a.publicKey, witness: b.publicKey });
    const binding = {
      principal: controller.id,
      completionId: randomUUID(),
      start: startReceipt,
      reportId: 1,
      fence: 'a'.repeat(64),
    };
    const issuedAt = Date.now();
    const shared = { binding, invocation, issuedAt, validUntil: issuedAt + 30000, outcome: 'success' };
    const add = (source, key, data) => {
      const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source, record: { ...shared, ...data } });
      ledger.append(source, payload, sign(null, Buffer.from(payload), key.privateKey));
    };
    add('controller', a, { released: true, exclusiveTerminal: true });
    add('witness', b, {
      noIrreversibleEffect: true,
      acceptance: 'verified',
      requiredDelivery: 'verified',
      issuedAt: mode === 'early' ? issuedAt - 5000 : issuedAt,
    });
    assert.throws(() => ledger.confirmStopped(binding));
    const stop = {
      claimIdentity,
      baseRev: startReceipt.committedRev,
      attempt: 1,
      generation: queueClaim.generation,
      queueId: queueClaim.id,
    };
    const revoke = async (connection = current) =>
      (await post(endpoint + 'reconciliation-revoke', stop, controller, connection)).control;
    const read = async (connection = current) =>
      (
        await connection.route(
          'GET',
          ['tasks', String(task.id), 'reconciliation-control'],
          new URLSearchParams({ claimIdentity }),
          {},
          controller,
        )
      )[1].control;
    const arm = async () =>
      (
        await post(endpoint + 'reconciliation-arm', {
          ...stop,
          completionId: binding.completionId,
          fence: binding.fence,
        })
      ).control;
    const outcome = (state, launchState) => ({
      state,
      terminal: 'revoked',
      launch: { state: launchState, claimIdentity, invocation },
    });
    const unknown = { state: 'unknown', terminal: 'revoked', launch: { state: 'unknown' } };
    const expected =
      mode === 'unknown' ? unknown : consumed ? outcome('stop-pending', 'consumed') : outcome('revoked', 'unused');
    if (mode === 'unknown') db.prepare("update ordinary_launch set receipt='{}' where claim=?").run(claimIdentity);
    // Два соединения. До расхода отзыв не даёт выполнить отложенный запрос.
    // После расхода даже соединение v2 должно увидеть незакрытый запуск v3.
    if (mode === 'unused') {
      db.exec(`create trigger fail_close before update of closed on ordinary_launch
        begin select raise(abort,'Сбой закрытия запуска'); end`);
      await assert.rejects(revoke(peer), /Сбой закрытия запуска/);
      assert.deepEqual(await read(), { state: 'unarmed' });
      assert.equal(db.prepare('select closed from ordinary_launch where claim=?').get(claimIdentity).closed, null);
      db.exec('drop trigger fail_close');
    }
    assert.deepEqual(await revoke(peer), expected);
    assert.deepEqual(await read(), expected);
    await assert.rejects(launch(), conflict);
    current.close();
    current = openDev(dir, options);
    assert.deepEqual(await read(), expected);
    assert.deepEqual(await revoke(), expected);
    assert.deepEqual(await arm(), expected);
    assert.deepEqual(await read(peer), expected);
    assert.equal(current.getTask(task.id).status, 'doing');
    if (mode === 'unknown') {
      assert.equal(db.prepare('select closed from ordinary_launch where claim=?').get(claimIdentity).closed, null);
      await assert.rejects(post(endpoint + 'start', { takeover: true, branch: 'feat/other' }, admin, old), conflict);
      return;
    }
    const body = { takeover: true, branch: 'feat/other' };
    if (consumed) {
      await assert.rejects(post(endpoint + 'start', body, admin, old), conflict);
      await assert.rejects(post(endpoint + 'requeue', {}, admin), conflict);
      await assert.rejects(post(endpoint + 'start', body, admin, old), conflict);
      if (mode === 'early') {
        assert.throws(() => ledger.confirmStopped(binding));
        await assert.rejects(post(endpoint + 'start', body, admin, old), conflict);
      } else {
        ledger.confirmStopped(binding);
        ledger.confirmStopped(binding);
        const stopped = outcome('stopped', 'stopped');
        assert.deepEqual(await read(), stopped);
        assert.deepEqual(await revoke(), stopped);
        // Старый Pack может сменить владельца только после подтверждения остановки.
        const writer = process.env.OCW_LEGACY_PACK ? (await import(process.env.OCW_LEGACY_PACK)).openDev(dir) : old;
        if (writer !== old) t.after(() => writer.close());
        assert.equal((await post(endpoint + 'start', body, admin, writer)).task.branch, body.branch);
        assert.deepEqual(await read(), stopped);
      }
    } else assert.equal((await post(endpoint + 'start', body, admin, old)).task.branch, body.branch);
  });

test('Атомарная отметка — чужой писатель, откат, перезапуск и повтор после снятия', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-check-'));
  const pack = openDev(dir, options);
  const file = join(dir, 'dev.db');
  const db = new DatabaseSync(file);
  const peer = new DatabaseSync(file);
  t.after(async () => {
    peer.close();
    db.close();
    pack.close();
    await rm(dir, { recursive: true, force: true });
  });
  const send = (method, path, body, who = controller) =>
    pack.route(method, path.split('/'), new URLSearchParams(), body, who).then(([, data]) => data);
  const criterion = 'Проверить правку';
  const { task } = await send(
    'POST',
    'tasks',
    { title: 'local', project: 'fixture-docs', status: 'queued', checklist: [criterion] },
    admin,
  );
  const route = 'tasks/' + task.id + '/';
  const invocation = randomUUID(),
    claimIdentity = randomUUID();
  const queueClaim = { id: randomUUID(), generation: task.queueGeneration, attempt: 1, claimIdentity };
  const branch = 'feat/fixture',
    executorId = 'freellmapi',
    profileId = 'ordinary-local-code-v1';
  const selected = {
    devId: task.id,
    project: task.project,
    queueId: queueClaim.id,
    queueGeneration: task.queueGeneration,
    trackerRev: task.rev,
    executorId,
    executionProfileId: profileId,
    attempt: { number: 1 },
  };
  await send('PUT', 'worker', { currentByExecutor: { main: null, freellmapi: selected }, waiting: [] });
  const { startReceipt: receipt } = await send('POST', route + 'reconcile-start-exclusive', {
    invocation,
    queueClaim,
    baseRev: task.rev,
    executorId,
    profileId,
    branch,
  });
  await send('POST', route + 'reconcile-launch', { invocation, claimIdentity });
  const artifact = 'b'.repeat(64);
  const { notes } = await send('POST', route + 'notes', {
    kind: 'report',
    text: 'ordinary-review.json sha256 ' + artifact,
  });
  const expected = {
    protocol: 'ordinary-check-fixture-v1',
    receipt,
    invocation,
    reportId: notes.find((n) => n.kind === 'report').id,
    commit: 'a'.repeat(40),
    artifact,
    num: 1,
    criterion,
  };
  const a = generateKeyPairSync('ed25519'),
    b = generateKeyPairSync('ed25519');
  const policy = {
    principal: controller.id,
    operatorId: admin.id,
    controller: a.publicKey,
    witness: b.publicKey,
    branch,
    criterion,
  };
  for (const operatorKey of [policy.controller, policy.witness, a.privateKey, null])
    assert.throws(() => openOrdinaryCheck(db, { ...policy, operatorKey }), conflict);
  const apply = openOrdinaryCheck(db, policy);
  let issuedAt = Date.now();
  function ticket(extra = {}, key = b.privateKey) {
    const scope = { ...expected, issuedAt, validUntil: issuedAt + 10000, ...extra };
    return { scope, signature: sign(null, Buffer.from(JSON.stringify(scope)), key).toString('base64') };
  }
  let approval = ticket();
  const mark = () => apply(admin, expected, approval);
  const state = () => [
    peer.prepare('select done from checks').get().done,
    peer.prepare('select count(*) n from ordinary_check_receipt').get().n,
  ];
  assert.throws(() => apply(controller, expected, approval), { status: 403 });
  assert.throws(() => apply({ ...admin, id: 'other' }, expected, approval), { status: 403 });
  for (const bad of [
    ticket({}, a.privateKey),
    ticket({ validUntil: issuedAt }),
    ticket({ validUntil: issuedAt + 10001 }),
    ticket({ invocation: randomUUID() }),
  ])
    assert.throws(() => apply(admin, expected, bad), conflict);
  await send('POST', route + 'notes', { kind: 'report', text: 'Результат изменён' });
  assert.throws(mark, conflict);
  assert.deepEqual(state(), [0, 0]);
  const next = await send('POST', route + 'notes', { kind: 'report', text: 'ordinary-review.json sha256 ' + artifact });
  assert.throws(mark, conflict);
  expected.reportId = Math.max(...next.notes.filter((n) => n.kind === 'report').map((n) => n.id));
  issuedAt = Date.now();
  approval = ticket();
  peer.exec('begin immediate');
  assert.throws(mark, /locked/);
  peer.exec('rollback');
  db.exec("create temp trigger fail_mark before update of done on checks begin select raise(abort,'test-abort'); end");
  assert.throws(mark, /test-abort/);
  db.exec('drop trigger fail_mark');
  assert.deepEqual(state(), [0, 0]);
  let blocked = false;
  db.function('compete', () => {
    try {
      peer.prepare('update tasks set rev=rev+1 where id=?').run(task.id);
    } catch (error) {
      blocked = error.errcode === 5;
    }
    return 0;
  });
  db.exec('create temp trigger race_mark before update of done on checks begin select compete(); end');
  assert.deepEqual(mark().applied.done, [1]);
  assert.equal(blocked, true);
  assert.deepEqual(state(), [1, 1]);
  await send('POST', route + 'checks', { undone: [1] }, admin);
  const reopened = new DatabaseSync(file);
  try {
    assert.throws(() => openOrdinaryCheck(reopened, policy)(admin, expected, approval), conflict);
    assert.deepEqual(state(), [0, 1]);
  } finally {
    reopened.close();
  }
});

for (const dynamic of [false, true])
  test('Пара через v3 — ' + (dynamic ? 'отдельная подпись оператора' : 'заданный хеш'), (t) => checkPair(t, dynamic));

for (const outcome of ['partial', 'failed']) test('Остаток через v3 — ' + outcome, (t) => checkPair(t, false, outcome));

for (const outcome of ['partial', 'failed'])
  test('Оператор подтверждает остаток — ' + outcome, (t) => checkPair(t, true, outcome));

for (const mismatch of ['done', 'different', 'accepted-result', 'wrong-commit'])
  test('Остаток запрещён до снятия снимка — ' + mismatch, (t) => checkPair(t, false, 'partial', mismatch));

test('Адресная попытка v3 без снимка Pack', (t) => checkPair(t, false, null, null, true));
for (const missing of ['controller', 'control', 'both'])
  test('Раздельный допуск v3 без полномочий ' + missing, (t) => checkPair(t, false, null, null, true, missing));

test('Две роли v3 — независимые подписи, однократный запуск, завершение после рестарта', (t) =>
  checkPair(t, false, null, null, true, null, true));

for (const mode of ['armed', 'unarmed', 'expired'])
  test('Остановка пары — ' + mode, (t) => checkPair(t, false, null, null, true, null, true, mode));

for (const note of ['', 'Неизменяемое задание'])
  test('Полная квитанция — note ' + JSON.stringify(note), (t) =>
    checkPair(t, false, null, null, true, null, true, null, note),
  );

for (const executor of ['main', 'freellmapi'])
  test('Адресный bounded docs — ' + executor, (t) =>
    checkPair(t, false, null, null, true, null, true, null, undefined, executor),
  );

test('Три пункта документов фиксируются только вместе с терминальной квитанцией', (t) =>
  checkPair(t, true, null, null, true, null, true, null, undefined, 'main', true));

test('Bounded docs требует политику независимой пары', async () => {
  const request = {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'fixture-docs',
    expectedRev: 1,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'bounded-docs-review-v1',
    branch: 'feat/fixture',
    invocation: randomUUID(),
    note: 'Проверить документацию',
    stateVersion: 5,
    expiresAt: Date.now() + 10000,
  };
  const principal = 'admission:fixture';
  await assert.rejects(
    async () =>
      admittedStart({ principal, exclusive: true, signed: true, enroll() {}, pair: undefined }, 1, request, {
        via: 'key',
        role: 'worker',
        id: principal,
      }),
    { status: 409 },
  );
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(
      () =>
        admissionPair({
          db,
          admission: principal,
          policy: undefined,
          keys: {
            controller: generateKeyPairSync('ed25519').publicKey,
            witness: generateKeyPairSync('ed25519').publicKey,
          },
          attest: { key: generateKeyPairSync('ed25519').publicKey, read() {} },
          exclude() {},
        }),
      { status: 409 },
    );
    const launch = openOrdinaryLaunch(db, false);
    for (const executorId of ['main', 'freellmapi'])
      assert.throws(
        () =>
          launch.assigned(
            {
              devId: 1,
              project: request.project,
              generation: 1,
              queueId: request.queueId,
              attempt: 1,
              committedRev: 2,
            },
            {
              currentByExecutor: {
                main: null,
                freellmapi: {
                  devId: 1,
                  project: request.project,
                  queueId: request.queueId,
                  queueGeneration: 1,
                  trackerRev: 1,
                  executorId,
                  executionProfileId: 'bounded-docs-review-v1',
                  attempt: { number: 1 },
                },
              },
              waiting: [],
              activeByProvider: {},
              instances: [],
            },
          ),
        { status: 409 },
      );
  } finally {
    db.close();
  }
});

async function checkPair(
  t,
  dynamic,
  outcome,
  mismatch,
  direct = false,
  missing = null,
  split = false,
  stopMode = null,
  grantNote = compositionMode ? 'Изолированная GH композиция TaskService' : undefined,
  boundedExecutor = null,
  multiple = false,
) {
  if (compositionMode) compositionClosureKind();
  if (boundedExecutor) grantNote = 'Проверить документацию в изолированном контуре';
  let excluded = false;
  let verifyLaunch;
  let previousProof;
  const fresh = (binding) => ({ binding, exclusive: true, validUntil: Date.now() + 5000 });
  async function rejectInvalidProofs(action, phase) {
    const reader = new DatabaseSync(join(dir, 'dev.db'), { readOnly: true });
    const tables = [
      'tasks',
      'notes',
      'task_admissions',
      'worker_start_receipt',
      'worker_reconcile_control',
      'ordinary_launch',
    ];
    const state = () => tables.map((table) => reader.prepare('select * from ' + table).all());
    try {
      const before = state();
      for (const invalid of [
        () => undefined,
        () => false,
        () => true,
        () => {
          throw Error('Источник недоступен');
        },
        async (binding) => fresh(binding),
        async () => {
          throw Error('Сбой проверки');
        },
        (binding) => ({ ...fresh(binding), exclusive: false }),
        (binding) => ({ ...fresh(binding), validUntil: Date.now() - 1 }),
        (binding) => ({ ...fresh(binding), validUntil: Date.now() + 60000 }),
        (binding) => fresh({ ...binding }),
        () => previousProof,
      ]) {
        let called = false;
        verifyLaunch = (binding) => {
          called = true;
          return invalid(binding);
        };
        await assert.rejects(action(), conflict);
        assert.equal(called, true);
        assert.deepEqual(state(), before);
      }
    } finally {
      reader.close();
    }
    verifyLaunch = (binding) => {
      if (
        binding.phase !== phase ||
        binding.principal !== controller.id ||
        binding.start.claimIdentity !== claimIdentity ||
        binding.invocation !== invocation ||
        binding.stateVersion !== 5 ||
        binding.start.generation !== task.queueGeneration ||
        !Object.isFrozen(binding) ||
        !Object.isFrozen(binding.start) ||
        !/^[a-f0-9]{64}$/.test(binding.admissionDigest)
      )
        return false;
      if (phase === 'consume' && previousProof.binding.admissionDigest !== binding.admissionDigest) return false;
      previousProof = fresh(binding);
      return previousProof;
    };
  }
  const operator = generateKeyPairSync('ed25519');
  const dir = await mkdtemp(join(tmpdir(), 'pack-pair-'));
  const a = compositionMode ? compositionControllerKey() : generateKeyPairSync('ed25519'),
    b = generateKeyPairSync('ed25519');
  const admission = missing || split ? { ...controller, id: 'admission:local' } : controller;
  const paired = {
    ...options,
    ...(missing && {
      authorizeReconciliationController: (who) => authorized(who) || (who.id === admission.id && missing === 'control'),
      authorizeReconciliationControl: (who) => authorized(who) || (who.id === admission.id && missing === 'controller'),
    }),
    ...(direct && {
      admissionPrincipal: admission.id,
      verifyAdmissionExclusion: (x) => (x.phase ? verifyLaunch(x) : excluded && x.stateVersion === 5),
    }),
    verifyReconciliationAuthority: undefined,
    ordinaryEvidenceKeys: { controller: a.publicKey, witness: b.publicKey },
  };
  let pack = openDev(dir, options);
  t.after(async () => {
    pack.close();
    await rm(dir, { recursive: true, force: true });
  });
  const send = (method, path, body = {}, who = controller, query = {}) =>
    pack.route(method, path.split('/'), new URLSearchParams(query), body, who).then(([, data]) => data);
  const post = (path, body, who) => send('POST', path, body, who);
  const checklist = multiple ? ['Допуск', 'Проверить правку', 'Сверить результат'] : ['Проверить правку'];
  const criterion = multiple ? 'checklist-v1:' + JSON.stringify(checklist) : checklist[0];
  const { task } = await post(
    'tasks',
    {
      title: 'local',
      project: 'fixture-docs',
      status: 'queued',
      checklist,
    },
    admin,
  );
  const path = 'tasks/' + task.id + '/';
  const publish = (body, who) => post(path + 'reconciliation-evidence', body, who);
  await assert.rejects(publish({}), { status: 404 });
  pack.close();
  pack = openDev(dir, paired);
  const { reconciliation } = await send('GET', 'worker/reconciliation-capability');
  assert.equal(reconciliation.evidence, 'signed-pair-v1');
  assert.equal(reconciliation.revokeOutcome, 'terminal-launch-v1');
  const invocation = randomUUID(),
    fixtureCompletionId = randomUUID(),
    claimIdentity = randomUUID();
  const queueClaim = { id: randomUUID(), generation: task.queueGeneration, attempt: 1, claimIdentity };
  const profileId = boundedExecutor ? 'bounded-docs-review-v1' : 'ordinary-local-code-v1',
    executorId = boundedExecutor ?? 'freellmapi';
  const artifact = { sourceCommit: (mismatch === 'wrong-commit' ? 'c' : 'b').repeat(40), changes: [] };
  const digest = createHash('sha256').update(JSON.stringify(artifact)).digest('hex');
  let calls = 0;
  const legacyOptions = {
    ...options,
    verifyReconciliationAuthority: () => {
      calls++;
      return null;
    },
  };
  const old = openDev(dir, legacyOptions);
  t.after(() => old.close());
  const approve = (body, who = admin) => post(path + 'reconciliation-check', body, who);
  await assert.rejects(approve({}), { status: 404 });
  const policy = {
    operatorId: admin.id,
    principal: controller.id,
    branch: 'feat/fixture',
    criterion,
    devId: task.id,
    project: task.project,
    queueId: queueClaim.id,
    generation: queueClaim.generation,
    attempt: 1,
    baseRev: task.rev,
    invocation,
    commit: 'b'.repeat(40),
    ...(dynamic
      ? { operatorKey: operator.publicKey }
      : { artifact: outcome && mismatch !== 'accepted-result' ? 'a'.repeat(64) : digest }),
  };
  pack.close();
  let independent;
  let fault;
  let previous;
  const phases = new Set();
  if (split) {
    paired.ordinaryCheckPolicy = { ...policy };
    independent = await observer(t, dir, { ...policy, admission: admission.id, claimIdentity, stateVersion: 5 });
    paired.attestAdmissionPair = {
      key: independent.key,
      read(message) {
        const [version, roles, phase, binding] = JSON.parse(message);
        assert.equal(version, 'ocw-admission-pair-v1');
        assert.deepEqual(roles.slice(0, 3), [admission.id, controller.id, admin.id]);
        assert.equal(binding.start.claimIdentity, claimIdentity);
        phases.add(phase);
        if (fault === 'replay') return previous;
        const pair = {
          controller: sign(null, Buffer.from(message), a.privateKey),
          witness: fault === 'single' ? sign(null, Buffer.from(message), a.privateKey) : independent.sign(message),
        };
        if (fault === 'missing') delete pair.witness;
        if (!fault) previous = pair;
        return pair;
      },
    };
  }
  pack = openDev(dir, { ...paired, ordinaryCheckPolicy: policy });
  const slot = {
    devId: task.id,
    project: task.project,
    queueId: queueClaim.id,
    queueGeneration: task.queueGeneration,
    trackerRev: task.rev,
    executorId,
    executionProfileId: profileId,
    attempt: { number: 1 },
  };
  let start;
  if (direct) {
    const capability = await send('GET', 'worker/reconciliation-capability');
    assert.equal(capability.reconciliation.admittedLaunch, missing ? undefined : 'invocation-v1');
    const body = {
      invocation,
      queueId: queueClaim.id,
      generation: queueClaim.generation,
      attempt: 1,
      claimIdentity,
      expectedRev: task.rev,
      project: task.project,
      executorId,
      profileId,
      branch: 'feat/fixture',
      ...(grantNote !== undefined ? { note: grantNote } : {}),
      stateVersion: 5,
      expiresAt: Date.now() + 10000,
    };
    if (boundedExecutor) {
      for (const patch of [
        { note: undefined },
        { note: '' },
        { note: ' leading' },
        { note: 'trailing ' },
        { note: 'a\0b' },
        { note: 'я'.repeat(513) },
        { profileId: 'arbitrary-profile' },
        { executorId: 'unknown' },
      ]) {
        await assert.rejects(post(path + 'start-admitted', { ...body, ...patch }, admission), (e) =>
          [400, 409].includes(e.status),
        );
        assert.equal((await send('GET', path.slice(0, -1), {}, admin)).task.status, 'queued');
      }
    }
    if (missing) {
      await assert.rejects(send('GET', 'worker/reconciliation-capability', {}, admission), { status: 403 });
      const reader = new DatabaseSync(join(dir, 'dev.db'), { readOnly: true });
      try {
        const version = () => reader.prepare('pragma data_version').get().data_version;
        const before = version();
        for (const action of ['start-admitted', 'admitted-receipt']) {
          await assert.rejects(post(path + action, body, controller), {
            status: 403,
          });
          await assert.rejects(post(path + action, body, admission), {
            status: 409,
            message: 'Не подтверждён адресный контроллер v3',
          });
          assert.equal(version(), before);
        }
      } finally {
        reader.close();
      }
      return;
    }
    let startRequest = () => post(path + 'start-admitted', body, admission);
    if (split) {
      const file = join(dir, 'key.json');
      const secret = 'tfca_' + 'a'.repeat(43);
      writeFileSync(
        file,
        JSON.stringify({
          id: admission.id,
          role: 'worker',
          project: task.project,
          tokenSha256: createHash('sha256').update(secret).digest('hex'),
        }),
        { mode: 0o600 },
      );
      assert.throws(() => openAdmissionHttp(file, admission.id).checkBody(body), { status: 400 });
      const auth = openAdmissionHttp(file, admission.id, { invocation: true });
      startRequest = async () => {
        const route = auth.authorize({
          url: '/task-admission/v1/tasks/' + task.id + '/start-admitted',
          method: 'POST',
          headersDistinct: { [ADMISSION_HEADER]: ['Bearer ' + secret] },
          headers: { 'content-type': 'application/json' },
        });
        auth.checkBody(body);
        return post(route.join('/'), body, auth.principal);
      };
      pack.close();
      pack = openDev(dir, paired);
      await assert.rejects(startRequest(), conflict);
      await send('GET', 'worker/reconciliation-capability');
    }
    if (split) {
      await assert.rejects(post(path + 'start-admitted', body, controller), { status: 403 });
      await assert.rejects(post(path + 'reconcile-start-exclusive', body, controller), { status: 403 });
      await assert.rejects(post(path + 'reconcile-launch', body, admission), { status: 403 });
      await assert.rejects(post(path + 'start-admitted', { ...body, branch: 'feat/other' }, admission), conflict);
    }
    await assert.rejects(post(path + 'start-admitted', { ...body, invocation: undefined }, admission), conflict);
    await rejectInvalidProofs(startRequest, 'start');
    if (split) {
      for (fault of ['missing', 'single', 'replay']) {
        await assert.rejects(startRequest(), conflict);
        assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'queued');
      }
      fault = null;
    }
    ({ startReceipt: start } = await startRequest());
    if (split) {
      pack.close();
      // Прежняя версия с одним ключом не может присвоить квитанцию новой пары.
      const prior = process.env.OCW_BEFORE_PAIR ? (await import(process.env.OCW_BEFORE_PAIR)).openDev : openDev;
      const { attestAdmissionPair: _ignored, ...legacy } = paired;
      const revoke = () =>
        post(path + 'reconciliation-revoke', {
          claimIdentity,
          baseRev: start.committedRev,
          attempt: 1,
          generation: queueClaim.generation,
          queueId: queueClaim.id,
        });
      pack = prior(dir, { ...legacy, admissionPrincipal: controller.id });
      await assert.rejects(revoke(), conflict);
      await assert.rejects(
        post(path + 'reconcile-launch', { claimIdentity, invocation, stateVersion: 5, expiresAt: Date.now() + 5000 }),
        { status: 404 },
      );
      await assert.rejects(post(path + 'start-admitted', body, controller), conflict);
      pack.close();
      pack = openDev(dir, { ...paired, admissionPrincipal: 'rotated' });
      await assert.rejects(revoke(), conflict);
      await send('GET', 'worker/reconciliation-capability');
      await assert.rejects(post(path + 'admitted-receipt', body, { ...admission, id: 'rotated' }), conflict);
      pack.close();
      await independent.stop();
      independent = await observer(t, dir, { ...policy, admission: admission.id, claimIdentity, stateVersion: 5 });
      assert.ok(independent.key.equals(paired.attestAdmissionPair.key));
      pack = openDev(dir, paired);
      assert.deepEqual((await post(path + 'admitted-receipt', body, admission)).startReceipt, start);
      await assert.rejects(startRequest(), conflict);
      await send('GET', 'worker/reconciliation-capability');
      assert.deepEqual((await startRequest()).startReceipt, start);
      const audit = new DatabaseSync(join(dir, 'dev.db'));
      try {
        const prior = audit.prepare("select observer from ordinary_pair_receipt where phase='start'").get();
        audit.prepare("update ordinary_pair_receipt set observer=zeroblob(64) where phase='start'").run();
        await assert.rejects(post(path + 'admitted-receipt', body, admission), conflict);
        await assert.rejects(revoke(), conflict);
        audit.prepare("update ordinary_pair_receipt set observer=? where phase='start'").run(prior.observer);
      } finally {
        audit.close();
      }
    }
    assert.deepEqual((await post(path + 'admitted-receipt', body, admission)).startReceipt, start);
    await assert.rejects(post(path + 'admitted-receipt', { ...body, invocation: randomUUID() }, admission), conflict);
  } else {
    await send('PUT', 'worker', { currentByExecutor: { main: null, freellmapi: slot }, waiting: [] });
    ({ startReceipt: start } = await post(path + 'reconcile-start-exclusive', {
      invocation,
      queueClaim,
      baseRev: task.rev,
      executorId,
      profileId,
      branch: 'feat/fixture',
    }));
  }
  if (direct && !boundedExecutor) {
    const ref = 'tfc:pack/pack:' + task.id;
    assert.equal(
      reconciliationOperation(
        ['tasks', encodeURIComponent(ref), 'reconciliation-evidence'],
        'POST',
        new URLSearchParams(),
      ).action,
      'reconciliation-evidence',
    );
    const identity = { devId: task.id, queueId: queueClaim.id };
    const running = {
      ...slot,
      attempts: 1,
      status: 'running',
      provider: executorId,
      attempt: { number: 1, branch: 'feat/fixture' },
    };
    const provider = { ...identity, provider: executorId, slot: 1, status: 'running', attempt: running.attempt };
    const instance = { id: executorId, paused: false, current: identity };
    const args = {
      consume: true,
      principal: 'daemon',
      who: { role: 'worker', id: 'daemon' },
      workerId: 'main',
      ref,
      snapshot: {
        publishedAt: Date.now(),
        publishedBy: 'main',
        paused: false,
        stateVersion: 5,
        instances: [instance, { id: 'main', paused: false, current: null }],
        current: running,
        waiting: [{ devId: task.id + 1, queueId: randomUUID() }],
        activeByProvider: { nvidia: null, freellmapi: provider },
        currentByExecutor: { main: null, freellmapi: running },
      },
      request: {
        invocation,
        claimIdentity,
        queueId: queueClaim.id,
        generation: queueClaim.generation,
        attempt: 1,
        expectedRev: task.rev,
        project: task.project,
        executorId,
        profileId,
        branch: 'feat/fixture',
        ...(grantNote !== undefined ? { note: grantNote } : {}),
      },
      taskStore: {
        admit: () => assert.fail(),
        lookupAdmission: (_, body) => post(path + 'admitted-receipt', body, admission),
        reconcile: (op, body) => post(path + op.action, body),
      },
    };
    const other = { ...identity, queueId: randomUUID() };
    const unreachable = () => assert.fail('Противоречивый снимок не должен попадать в Pack');
    for (const patch of [
      { paused: true },
      { publishedAt: Date.now() - 16000 },
      { current: other },
      { current: { ...running, queueGeneration: task.queueGeneration + 1 } },
      { waiting: [other] },
      { waiting: [{ ...identity, devId: task.id + 1 }] },
      { waiting: Array(100).fill(null) },
      { currentByExecutor: { freellmapi: running, main: other } },
      { currentByExecutor: { freellmapi: { ...running, attempt: { number: 2 } } } },
      { activeByProvider: { nvidia: other } },
      { activeByProvider: { freellmapi: { ...provider, attempt: { number: 2 } } } },
      { instances: [instance, { id: 'main', current: identity }] },
      { instances: [{ ...instance, current: other }] },
      { instances: [instance, instance] },
    ]) {
      for (const consume of [false, true])
        await assert.rejects(
          startAdmission({
            ...args,
            consume,
            taskStore: { ...args.taskStore, admit: unreachable, lookupAdmission: unreachable },
            snapshot: { ...args.snapshot, ...patch },
          }),
          conflict,
        );
    }
    verifyLaunch = fresh;
    await assert.rejects(startAdmission({ ...args, snapshot: { ...args.snapshot, stateVersion: 6 } }), conflict);
    const grant = { claimIdentity, invocation, stateVersion: 5, expiresAt: Date.now() + 10000 };
    for (const patch of [{ expiresAt: Date.now() - 1 }, { stateVersion: undefined }, { expiresAt: undefined }])
      await assert.rejects(post(path + 'reconcile-launch', { ...grant, ...patch }), conflict);
    await rejectInvalidProofs(() => startAdmission(args), 'consume');
    if (split) {
      fault = 'replay';
      await assert.rejects(startAdmission(args), conflict);
      fault = 'single';
      await assert.rejects(startAdmission(args), conflict);
      fault = null;
    }
    assert.deepEqual((await startAdmission(args)).launch, { invocation, claimIdentity });
    await assert.rejects(startAdmission(args), conflict);
  } else if (boundedExecutor) {
    verifyLaunch = fresh;
    const grant = { invocation, claimIdentity, stateVersion: 5, expiresAt: Date.now() + 10000 };
    assert.deepEqual((await post(path + 'reconcile-launch', grant)).launch, { invocation, claimIdentity });
    await assert.rejects(post(path + 'reconcile-launch', grant), conflict);
  } else await post(path + 'reconcile-launch', { invocation, claimIdentity });
  if (compositionMode) {
    const request = {
      queueId: queueClaim.id,
      generation: queueClaim.generation,
      attempt: 1,
      project: task.project,
      expectedRev: task.rev,
      claimIdentity,
      executorId,
      profileId,
      branch: 'feat/fixture',
      invocation,
      ...(grantNote !== undefined ? { note: grantNote } : {}),
    };
    await serveAuthorityComposition({
      dir,
      taskId: task.id,
      request,
      controllerSpkiDerBase64: a.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      stateVersion: 5,
      completionId: fixtureCompletionId,
      closeCanonical: async (kind) => {
        stopMode = kind === 'stopped' ? 'armed' : null;
        await finishPair();
      },
      readClosureState: async () => {
        const reader = new DatabaseSync(join(dir, 'dev.db'), { readOnly: true });
        try {
          const control = reader
            .prepare(
              'select completion_id from worker_reconcile_control where task_id=? and start_identity=? and principal=?',
            )
            .get(task.id, claimIdentity, controller.id);
          const result = await send('GET', path + 'reconciliation-control', {}, controller, { claimIdentity });
          return { state: result.control.state, completionId: control?.completion_id };
        } finally {
          reader.close();
        }
      },
      revoke: () =>
        post(path + 'reconciliation-revoke', {
          claimIdentity,
          baseRev: start.committedRev,
          attempt: 1,
          generation: queueClaim.generation,
          queueId: queueClaim.id,
        }),
    });
    return;
  }
  if (split)
    await exerciseAuthorityReceipt({
      dir,
      taskId: task.id,
      claimIdentity,
      invocation,
      frozenRequest: {
        ...(grantNote !== undefined ? { note: grantNote } : {}),
        queueId: queueClaim.id,
        generation: queueClaim.generation,
        attempt: 1,
        project: task.project,
        expectedRev: task.rev,
        claimIdentity,
        executorId,
        profileId,
        branch: 'feat/fixture',
        invocation,
      },
      rotatedOptions: {
        ...paired,
        ordinaryCheckPolicy: policy,
        ordinaryEvidenceKeys: {
          controller: generateKeyPairSync('ed25519').publicKey,
          witness: generateKeyPairSync('ed25519').publicKey,
        },
        attestAdmissionPair: {
          key: generateKeyPairSync('ed25519').publicKey,
          read() {
            throw Error('Историческое чтение не запрашивает новые подписи');
          },
        },
      },
    });
  return finishPair();
  async function finishPair() {
    const { notes } = await post(
      path + 'notes',
      {
        kind: 'report',
        text: 'ordinary-review.json sha256 ' + digest,
      },
      split ? admin : controller,
    );
    if (outcome) {
      if (mismatch === 'done') await post(path + 'checks', { done: [1] }, admin);
      if (mismatch === 'different') await post(path + 'checks', { add: ['Другой пункт'] }, admin);
      await send('PUT', 'worker', { waiting: [], currentByExecutor: { main: null, freellmapi: null } });
      const { fence } = await send('GET', path + 'reconciliation-fence', {}, controller, { claimIdentity });
      const binding = {
        principal: controller.id,
        completionId: randomUUID(),
        start,
        reportId: notes.find((n) => n.kind === 'report').id,
        fence,
      };
      const issuedAt = Date.now();
      const common = { binding, invocation, issuedAt, validUntil: issuedAt + 30000, outcome };
      const statement = (source, key, data) => {
        const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source, record: { ...common, ...data } });
        return {
          source,
          claimIdentity,
          payload,
          signature: sign(null, Buffer.from(payload), key.privateKey).toString('base64'),
        };
      };
      const remainder = { num: 1, criterion, reason: outcome === 'partial' ? 'handoff' : 'local-validation-failed' };
      const scope = {
        protocol: 'ordinary-remainder-v1',
        binding,
        invocation,
        commit: policy.commit,
        artifact: digest,
        outcome,
        remainder,
        issuedAt,
        validUntil: common.validUntil,
      };
      const witness = (extra = {}) =>
        statement('witness', b, {
          noIrreversibleEffect: true,
          safeRemainder: true,
          requiredDelivery: 'none-pending',
          acceptance: 'incomplete',
          artifact,
          remainder,
          ...(dynamic ? { remainderSignature: countersign(scope) } : {}),
          ...extra,
        });
      const first = statement('controller', a, { released: true, exclusiveTerminal: true });
      assert.equal((await publish(first)).proof, null);
      if (dynamic) {
        for (const remainderSignature of [
          undefined,
          countersign({ ...scope, protocol: 'ordinary-check-fixture-v1' }),
          countersign(scope, a.privateKey),
          countersign(scope, b.privateKey),
          countersign({ ...scope, binding: { ...binding, completionId: randomUUID() } }),
        ])
          await assert.rejects(publish(witness({ remainderSignature })), conflict);
      }
      if (mismatch) {
        await assert.rejects(publish(witness()), conflict);
        assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'doing');
        return;
      }
      for (const bad of [
        { artifact: { ...artifact, changes: [{ file: 'other' }] } },
        { artifact: { ...artifact, sourceCommit: 'c'.repeat(40) } },
        { artifact: undefined },
        { acceptedCheck: {} },
        { remainder: undefined },
        { remainder: { num: 1, criterion, reason: 'unknown' } },
        { requiredDelivery: 'unknown' },
        { noIrreversibleEffect: false },
      ])
        await assert.rejects(publish(witness(bad)), conflict);
      assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'doing');
      pack.close();
      pack = openDev(dir, paired);
      assert.equal((await publish(witness())).proof.kind, 'releasable');
      const intent = {
        claimIdentity,
        baseRev: start.committedRev,
        attempt: 1,
        generation: queueClaim.generation,
        queueId: queueClaim.id,
        completionId: binding.completionId,
        fence,
      };
      await post(path + 'reconciliation-arm', intent);
      const commit = () => post(path + 'reconcile-attempt-ordered', intent);
      const result = await commit();
      assert.equal(result.receipt.status, 'todo');
      assert.deepEqual(await commit(), result);
      const after = (await send('GET', 'tasks/' + task.id, {}, admin)).task;
      assert.equal(after.status, 'todo');
      assert.equal(after.assignee ?? null, null);
      return;
    }
    const issued = Date.now();
    function countersign(scope, key = operator.privateKey) {
      return sign(
        null,
        Buffer.from(
          JSON.stringify(['ordinary-operator-v1', policy.operatorId, policy.principal, policy.branch, scope]),
        ),
        key,
      ).toString('base64');
    }
    function ticket(fields = {}) {
      const scope = {
        protocol: 'ordinary-check-fixture-v1',
        receipt: start,
        invocation,
        reportId: notes.find((n) => n.kind === 'report').id,
        commit: policy.commit,
        artifact: digest,
        num: 1,
        criterion,
        issuedAt: issued,
        validUntil: issued + 10000,
        ...fields,
      };
      return {
        scope,
        ...(dynamic ? { operatorSignature: countersign(scope) } : {}),
        signature: sign(null, Buffer.from(JSON.stringify(scope)), b.privateKey).toString('base64'),
      };
    }
    const exact = ticket();
    if (dynamic) {
      for (const operatorSignature of [
        undefined,
        exact.signature,
        countersign(exact.scope, a.privateKey),
        countersign(exact.scope, b.privateKey),
        countersign({ ...exact.scope, reportId: 99 }),
      ])
        await assert.rejects(approve({ ...exact, operatorSignature }), conflict);
    } else await assert.rejects(approve({ ...exact, operatorSignature: countersign(exact.scope) }), conflict);
    for (const who of [controller, { ...admin, id: 'foreign' }, { ...admin, via: 'site' }])
      await assert.rejects(approve(exact, who), { status: 403 });
    await assert.rejects(approve({ ...exact, by: admin.name }), { status: 400 });
    await assert.rejects(post('tasks/99999/reconciliation-check', exact, admin), conflict);
    policy.commit = 'c'.repeat(40);
    await assert.rejects(approve(ticket()), conflict);
    await assert.rejects(approve(ticket({ commit: exact.scope.commit, invocation: randomUUID() })), conflict);
    assert.deepEqual((await approve(exact)).applied.done, multiple ? [] : [1]);
    await assert.rejects(approve(exact), conflict);
    const acceptedCheck = { ...exact.scope };
    delete acceptedCheck.issuedAt;
    delete acceptedCheck.validUntil;
    const { fence } = await send('GET', path + 'reconciliation-fence', {}, controller, { claimIdentity });
    const binding = {
      principal: controller.id,
      completionId: fixtureCompletionId,
      start,
      reportId: notes.find((n) => n.kind === 'report').id,
      fence,
    };
    const issuedAt = Date.now();
    function envelope(source, key, fields = {}) {
      const record = {
        binding,
        invocation,
        issuedAt,
        validUntil: issuedAt + 30000,
        outcome: 'success',
        ...(source === 'controller'
          ? { released: true, exclusiveTerminal: true }
          : {
              noIrreversibleEffect: true,
              acceptance: 'verified',
              requiredDelivery: 'verified',
              acceptedCheck,
              artifact,
            }),
        ...fields,
      };
      const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source, record });
      return {
        source,
        claimIdentity,
        payload,
        signature: sign(null, Buffer.from(payload), key.privateKey).toString('base64'),
      };
    }
    if (stopMode) {
      const stopPublish = (body, who = controller) => post(path + 'reconciliation-stop-evidence', body, who);
      const stopIntent = {
        claimIdentity,
        baseRev: start.committedRev,
        attempt: 1,
        generation: queueClaim.generation,
        queueId: queueClaim.id,
        completionId: binding.completionId,
        fence,
      };
      const { completionId: _completion, fence: _fence, ...revokeIntent } = stopIntent;
      await assert.rejects(stopPublish(envelope('controller', a)), conflict);
      for (const who of [admin, { ...controller, id: 'runner' }])
        await assert.rejects(stopPublish(envelope('controller', a), who), { status: 403 });
      if (stopMode === 'armed')
        assert.equal((await post(path + 'reconciliation-arm', stopIntent)).control.state, 'armed');
      const now = Date.now();
      const firstStop = envelope('controller', a, {
        issuedAt: now,
        validUntil: now + (stopMode === 'expired' ? 30 : 800),
      });
      const secondStop = envelope('witness', b, { issuedAt: now, validUntil: now + 800 });
      if (stopMode === 'expired') {
        await publish(firstStop);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      assert.equal((await post(path + 'reconciliation-revoke', revokeIntent)).control.state, 'stop-pending');
      await assert.rejects(publish(firstStop), conflict);
      await assert.rejects(post(path + 'reconcile-attempt-ordered', stopIntent), conflict);
      if (stopMode === 'expired') {
        await assert.rejects(stopPublish(secondStop), conflict);
        return;
      }
      if (stopMode === 'unarmed') {
        const reportDb = new DatabaseSync(join(dir, 'dev.db'));
        const original = reportDb.prepare('select created_at from notes where id=?').get(binding.reportId).created_at;
        try {
          reportDb.prepare('update notes set created_at=1 where id=?').run(binding.reportId);
          const freshFence = (await send('GET', path + 'reconciliation-fence', {}, controller, { claimIdentity }))
            .fence;
          assert.equal(freshFence, binding.fence); // timestamp не входит в fingerprint отчёта, fence остаётся актуальным
          const signedOldReport = envelope('controller', a, { binding: { ...binding, fence: freshFence } });
          await assert.rejects(stopPublish(signedOldReport), conflict);
          assert.equal(reportDb.prepare('select count(*) as n from ordinary_evidence').get().n, 0);
        } finally {
          reportDb.prepare('update notes set created_at=? where id=?').run(original, binding.reportId);
          reportDb.close();
        }
      }

      for (const bad of [
        envelope('witness', b, { noIrreversibleEffect: false }),
        envelope('controller', a, { binding: { ...binding, completionId: randomUUID() } }),
        envelope('controller', a, { binding: { ...binding, fence: '0'.repeat(64) } }),
      ]) {
        if (
          bad.source === 'witness' ||
          (stopMode === 'unarmed' && JSON.parse(bad.payload).record.binding.completionId !== binding.completionId)
        )
          continue;
        await assert.rejects(stopPublish(bad), conflict);
      }
      assert.equal((await stopPublish(firstStop)).stop.state, 'evidence-pending');
      await assert.rejects(stopPublish(envelope('witness', b, { noIrreversibleEffect: false })), conflict);
      const audit = new DatabaseSync(join(dir, 'dev.db'));
      try {
        assert.throws(
          () => audit.prepare("update tasks set status='todo' where id=?").run(task.id),
          /OCW_ACTIVE_LAUNCH/,
        );
        audit.exec(
          "create trigger fail_stop before update of closed on ordinary_launch when new.closed='stopped' begin select raise(abort,'stop failure'); end",
        );
        await assert.rejects(stopPublish(secondStop), conflict);
        assert.equal(audit.prepare("select count(*) as n from ordinary_evidence where role='witness'").get().n, 0);
        audit.exec('drop trigger fail_stop');
      } finally {
        audit.close();
      }
      const ack = await stopPublish(secondStop);
      if (compositionMode && compositionClosureKind()) return;
      const closureRequest = {
        queueId: queueClaim.id,
        generation: queueClaim.generation,
        attempt: 1,
        project: task.project,
        expectedRev: task.rev,
        claimIdentity,
        executorId,
        profileId,
        branch: 'feat/fixture',
        invocation,
        ...(grantNote !== undefined ? { note: grantNote } : {}),
      };
      const writtenClosure = exerciseWrittenClosure({
        dir,
        id: task.id,
        kind: 'stopped',
        request: closureRequest,
        completionId: binding.completionId,
        paired,
      });

      assert.equal(ack.stop.state, 'stopped');
      assert.equal((await post(path + 'reconciliation-revoke', revokeIntent)).control.state, 'stopped');
      await assert.rejects(post(path + 'reconcile-attempt-ordered', stopIntent), conflict);
      pack.close();
      pack = openDev(dir, paired);
      await new Promise((resolve) => setTimeout(resolve, 850));
      const edit = new DatabaseSync(join(dir, 'dev.db'));
      try {
        edit.prepare('update tasks set rev=rev+1 where id=?').run(task.id);
        edit.prepare('update worker_start_receipt set identity=? where task_id=?').run(randomUUID(), task.id);
      } finally {
        edit.close();
      }
      assert.deepEqual(await stopPublish(firstStop), ack);
      assert.deepEqual(await stopPublish(secondStop), ack);
      exerciseWrittenClosure({
        dir,
        id: task.id,
        kind: 'stopped',
        request: closureRequest,
        completionId: binding.completionId,
        paired,
        expected: writtenClosure,
      });
      await exerciseWrittenClosureHttp({
        dir,
        id: task.id,
        kind: 'stopped',
        request: closureRequest,
        completionId: binding.completionId,
        expected: writtenClosure,
      });
      await assert.rejects(stopPublish({ ...secondStop, signature: firstStop.signature }), conflict);
      return;
    }
    const first = envelope('controller', a);
    for (const who of [admin, { ...controller, id: 'runner' }])
      await assert.rejects(publish(first, who), { status: 403 });
    await assert.rejects(publish({ ...first, by: controller.name }), { status: 400 });
    for (const bad of [
      { ...first, source: 'witness' },
      envelope('controller', b),
      envelope('controller', a, { invocation: randomUUID() }),
      envelope('controller', a, { binding: { ...binding, fence: '0'.repeat(64) } }),
    ])
      await assert.rejects(publish(bad), conflict);
    assert.equal((await publish(first)).proof, null);
    pack.close();
    pack = openDev(dir, paired);
    assert.equal((await publish(first)).proof, null);
    await assert.rejects(
      publish(envelope('witness', b, { binding: { ...binding, completionId: randomUUID() } })),
      conflict,
    );
    await assert.rejects(publish(envelope('witness', b, { outcome: 'failed' })), conflict);
    await assert.rejects(publish(envelope('witness', b, { acceptedCheck: null })), conflict);
    await assert.rejects(publish(envelope('witness', b, { artifact: { ...artifact, changes: [1] } })), conflict);
    const peer = new DatabaseSync(join(dir, 'dev.db'));
    try {
      if (dynamic) {
        peer.prepare('update ordinary_operator_signature set signature=?').run(exact.signature);
        await assert.rejects(publish(envelope('witness', b)), conflict);
        peer.prepare('update ordinary_operator_signature set signature=?').run(exact.operatorSignature);
      }
      peer.exec('begin immediate');
      peer.prepare("update ordinary_check_receipt set operator='foreign'").run();
      peer.exec('commit');
      await assert.rejects(publish(envelope('witness', b)), conflict);
      peer.prepare('update ordinary_check_receipt set operator=?').run(admin.id);
    } finally {
      peer.close();
    }
    const pair = await publish(envelope('witness', b, { validUntil: issuedAt + 22000 }));
    assert.equal(pair.proof.kind, 'accepted');
    assert.equal(pair.validUntil, issuedAt + 22000);
    assert.deepEqual(await publish(first), pair);
    assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'doing');
    if (!direct) await send('PUT', 'worker', { waiting: [], currentByExecutor: { main: null, freellmapi: null } });
    const intent = {
      claimIdentity,
      baseRev: start.committedRev,
      attempt: 1,
      generation: queueClaim.generation,
      queueId: queueClaim.id,
      completionId: binding.completionId,
      fence,
    };
    assert.equal((await post(path + 'reconciliation-arm', intent)).control.state, 'armed');
    if (direct) {
      pack.close();
      pack = openDev(dir, { ...paired, ordinaryCheckPolicy: { ...policy, commit: exact.scope.commit } });
      const finish = () => post(path + 'reconcile-attempt-ordered', intent);
      await assert.rejects(finish(), conflict);
      assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'doing');
      excluded = true;
      if (split) {
        fault = 'missing';
        await assert.rejects(finish(), conflict);
        assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'doing');
        fault = null;
        assert.deepEqual([...phases], ['start', 'consume', 'terminal']);
      }
      // Ошибка после закрытия резерва откатывает и карточку, и право запуска.
      const auditDb = new DatabaseSync(join(dir, 'dev.db'));
      try {
        auditDb.exec(`create trigger fail_terminal before update of status on tasks when new.status='review'
        begin select raise(abort,'Сбой фиксации результата'); end`);
        await assert.rejects(finish(), /Сбой фиксации результата/);
        assert.equal(
          auditDb.prepare('select closed from ordinary_launch where claim=?').get(claimIdentity).closed,
          null,
        );
        assert.equal(pack.getTask(task.id).status, 'doing');
        if (multiple) assert.equal(auditDb.prepare('select sum(done) n from checks where task_id=?').get(task.id).n, 0);
        auditDb.exec('drop trigger fail_terminal');
      } finally {
        auditDb.close();
      }
      const receipt = await finish();
      if (multiple)
        assert.deepEqual(
          (await send('GET', 'tasks/' + task.id, {}, admin)).task.checklist.map((x) => x.done),
          [true, true, true],
        );
      if (split && !compositionMode) {
        const terminalClosure = exerciseWrittenClosure({
          dir,
          id: task.id,
          kind: 'terminal',
          request: {
            queueId: queueClaim.id,
            generation: queueClaim.generation,
            attempt: 1,
            project: task.project,
            expectedRev: task.rev,
            claimIdentity,
            executorId,
            profileId,
            branch: 'feat/fixture',
            invocation,
            ...(grantNote !== undefined ? { note: grantNote } : {}),
          },
          completionId: binding.completionId,
          paired,
        });
        await exerciseWrittenClosureHttp({
          dir,
          id: task.id,
          kind: 'terminal',
          request: terminalClosure.verifiedRequest,
          completionId: binding.completionId,
          expected: terminalClosure,
        });
      }

      assert.deepEqual(await finish(), receipt);
      if (split) {
        const db = new DatabaseSync(join(dir, 'dev.db'), { readOnly: true });
        try {
          assert.deepEqual(
            db
              .prepare('select phase from ordinary_pair_receipt order by rowid')
              .all()
              .map((row) => row.phase),
            ['start', 'consume', 'terminal'],
          );
        } finally {
          db.close();
        }
      }
      const { completionId: _completionId, fence: _fence, ...stop } = intent;
      assert.deepEqual((await post(path + 'reconciliation-revoke', stop)).control, {
        state: 'committed',
        receipt: receipt.receipt,
      });
      assert.equal((await send('GET', 'tasks/' + task.id, {}, admin)).task.status, 'review');
      return;
    }
    const reopened = openDev(dir, legacyOptions);
    try {
      for (const legacy of [old, reopened]) {
        await assert.rejects(
          legacy.route(
            'POST',
            (path + 'reconcile-attempt-ordered').split('/'),
            new URLSearchParams(),
            intent,
            controller,
          ),
          conflict,
        );
      }
      assert.equal(calls, 0);
    } finally {
      reopened.close();
    }
    const audit = new DatabaseSync(join(dir, 'dev.db'));
    try {
      const ledger = openOrdinaryEvidence(audit, paired.ordinaryEvidenceKeys);
      assert.equal(ledger.verify(binding).kind, 'accepted');
      await post(path + 'checks', { undone: [1] }, admin);
      await post(path + 'checks', { done: [1] }, admin);
      assert.equal(ledger.verify(binding), null);
    } finally {
      audit.close();
    }
    await post(path + 'reconciliation-revoke', {
      claimIdentity,
      baseRev: start.committedRev,
      attempt: 1,
      generation: queueClaim.generation,
      queueId: queueClaim.id,
    });
    await assert.rejects(publish(first), conflict);
  }
}
