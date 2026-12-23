import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, createHash, sign, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readAuthorityClosureReceipt } from '../pack-server/lib/authority-closure-receipt.mjs';
import { admissionDigest } from '../pack-server/lib/task-admission.mjs';
import { reconciliationIntentDigest, reconciliationClaimDigest } from '../pack-server/lib/attempt-reconciliation.mjs';

const hash = (x) => createHash('sha256').update(x).digest('hex');
// Синтетическая persisted history: тестирует reader, не выдаёт production authority proof.
function fixture(path, kind, armed = true) {
  const db = new DatabaseSync(path),
    a = generateKeyPairSync('ed25519'),
    b = generateKeyPairSync('ed25519'),
    observer = generateKeyPairSync('ed25519');
  const der = (k) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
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
  };
  const start = {
    schema: 1,
    state: 'current',
    devId: 1,
    project: request.project,
    queueId: request.queueId,
    generation: 1,
    attempt: 1,
    claimIdentity: request.claimIdentity,
    holder: 'ocworker',
    committedRev: 2,
  };
  const scope = [
    'admission:fixture',
    'controller:fixture',
    'operator:fixture',
    1,
    request.project,
    request.branch,
    request.queueId,
    1,
    1,
    1,
    request.invocation,
    'a'.repeat(40),
    'b'.repeat(64),
    'Проверить правку',
    null,
    der(a),
    der(b),
    der(observer),
  ];
  const owner = 'pair:' + hash(JSON.stringify(scope)),
    digest = admissionDigest(1, request, { exclusive: true, pairOwner: owner }),
    consumed = Date.now() - 60000,
    completionId = randomUUID();
  db.exec(`create table ordinary_launch(task_id,claim,principal,invocation,receipt,consumed,closed);
    create table task_admissions(identity,task_id,digest,state_version);
    create table worker_reconcile_control(task_id,start_identity,principal,claim_digest,completion_id,intent_digest,expires_at,revoked_at);
    create table ordinary_pair_receipt(claim,phase,owner,statement,controller,observer);
    create table ordinary_evidence(completion,role,claim,invocation,payload,signature);
    create table notes(id,task_id,kind,created_at);
    create table worker_reconcile_receipt(principal,completion_id,payload_digest,task_id,start_identity,committed_rev,status,recorded_at);`);
  db.prepare('insert into ordinary_launch values(?,?,?,?,?,?,?)').run(
    1,
    request.claimIdentity,
    scope[1],
    request.invocation,
    JSON.stringify(start),
    consumed,
    kind === 'stopped' ? 'stopped' : 'committed',
  );
  db.prepare('insert into task_admissions values(?,?,?,?)').run(request.claimIdentity, 1, digest, 5);
  const binding = { principal: scope[1], start, completionId, fence: 'c'.repeat(64), reportId: 1 };
  const intent = {
    claimIdentity: request.claimIdentity,
    queueId: request.queueId,
    generation: 1,
    attempt: 1,
    baseRev: 2,
    completionId,
    fence: binding.fence,
  };
  const intentDigest = reconciliationIntentDigest(1, intent);
  db.prepare('insert into worker_reconcile_control values(?,?,?,?,?,?,?,?)').run(
    1,
    request.claimIdentity,
    scope[1],
    reconciliationClaimDigest(1, intent, owner),
    armed ? completionId : null,
    armed ? intentDigest : null,
    consumed + 30000,
    kind === 'stopped' ? consumed + 200 : null,
  );
  db.prepare('insert into notes values(?,?,?,?)').run(1, 1, 'report', consumed + 1);
  for (const phase of kind === 'terminal' ? ['start', 'consume', 'terminal'] : ['start', 'consume']) {
    const phaseBinding = {
      principal: scope[1],
      start,
      ...(phase === 'terminal' ? { completionId, fence: binding.fence } : { phase, invocation: request.invocation }),
      admissionDigest: digest,
      stateVersion: 5,
    };
    const statement = JSON.stringify(['ocw-admission-pair-v1', scope, phase, phaseBinding, consumed - 1, randomUUID()]);
    db.prepare('insert into ordinary_pair_receipt values(?,?,?,?,?,?)').run(
      request.claimIdentity,
      phase,
      owner,
      statement,
      sign(null, Buffer.from(statement), a.privateKey),
      sign(null, Buffer.from(statement), observer.privateKey),
    );
  }
  for (const [role, key] of [
    ['controller', a],
    ['witness', b],
  ]) {
    const record = {
      binding,
      invocation: request.invocation,
      issuedAt: consumed + 100,
      validUntil: consumed + 30100,
      outcome: 'success',
      ...(role === 'controller'
        ? { released: true, exclusiveTerminal: true }
        : { noIrreversibleEffect: true, acceptance: 'verified', requiredDelivery: 'verified' }),
    };
    const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: role, record });
    db.prepare('insert into ordinary_evidence values(?,?,?,?,?,?)').run(
      completionId,
      role,
      request.claimIdentity,
      request.invocation,
      payload,
      sign(null, Buffer.from(payload), key.privateKey),
    );
  }
  if (kind === 'terminal')
    db.prepare('insert into worker_reconcile_receipt values(?,?,?,?,?,?,?,?)').run(
      scope[1],
      completionId,
      intentDigest,
      1,
      request.claimIdentity,
      3,
      'review',
      consumed + 150,
    );
  return {
    db,
    body: { schema: 1, request, completionId },
    who: { id: 'authority:fixture', role: 'authority', via: 'key' },
    scope,
  };
}

for (const [kind, armed] of [
  ['stopped', true],
  ['stopped', false],
  ['terminal', true],
])
  test('Историческая closure — ' + kind + ' armed=' + armed, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'closure-read-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'history.db'),
      f = fixture(path, kind, armed);
    let db = f.db;
    t.after(() => db.close());
    const read = (body = f.body, who = f.who, id = 1) => readAuthorityClosureReceipt(db, id, kind, body, who);
    const before = db.prepare('select total_changes() as n').get().n;
    const result = read();
    assert.equal(result.kind, kind);
    assert.equal(result.taskId, 1);
    assert.deepEqual(result.verifiedRequest, f.body.request);
    assert.equal(db.prepare('select total_changes() as n').get().n, before);
    // Новая карточка, latest-start и текущая ротация ключей не переименовывают историческую попытку.
    db.exec(
      'create table worker_start_receipt(task_id,identity);create table current_keys(key);create table tasks(id,rev);',
    );
    db.prepare('insert into worker_start_receipt values(?,?)').run(1, randomUUID());
    db.prepare('insert into current_keys values(?)').run('rotated');
    db.exec('insert into tasks values(1,999)');
    assert.deepEqual(read(), result);
    db.close();
    db = new DatabaseSync(path);
    assert.deepEqual(read(), result);
    for (const who of [
      { ...f.who, role: 'worker' },
      { ...f.who, via: 'site' },
      { ...f.who, id: 'controller:fixture' },
    ])
      assert.throws(() => read(f.body, who), { status: 403 });
    assert.throws(() => read({ ...f.body, completionId: randomUUID() }), { status: 409 });
    assert.throws(() => read({ ...f.body, request: { ...f.body.request, project: 'other' } }), { status: 409 });
    assert.throws(() => read(f.body, f.who, 2), { status: 409 });
    const mutations = [
      ['ordinary_launch', "update ordinary_launch set closed='unused'"],
      ['ordinary_launch', 'update ordinary_launch set consumed=-1'],
      ['task_admissions', "update task_admissions set digest='bad'"],
      ['worker_reconcile_control', "update worker_reconcile_control set claim_digest='bad'"],
      ['ordinary_pair_receipt', "update ordinary_pair_receipt set statement=statement || ' '"],
      ['ordinary_evidence', "update ordinary_evidence set payload=payload || ' '"],
      ['notes', 'update notes set created_at=1'],
      ...(kind === 'terminal'
        ? [
            ['worker_reconcile_receipt', "update worker_reconcile_receipt set status='todo'"],
            ['worker_reconcile_control', "update worker_reconcile_control set intent_digest='bad'"],
            ['ordinary_pair_receipt', "delete from ordinary_pair_receipt where phase='terminal'"],
          ]
        : [['worker_reconcile_control', 'update worker_reconcile_control set revoked_at=null']]),
    ];
    for (const [table, sql] of mutations) {
      const rows = db.prepare('select * from ' + table).all();
      try {
        db.exec(sql);
        assert.throws(read, { status: 409 }, sql);
      } finally {
        db.exec('delete from ' + table);
        for (const row of rows) {
          const names = Object.keys(row);
          db.prepare(
            'insert into ' + table + '(' + names.join(',') + ') values(' + names.map(() => '?').join(',') + ')',
          ).run(...names.map((k) => row[k]));
        }
      }
      assert.deepEqual(read(), result);
    }
  });
