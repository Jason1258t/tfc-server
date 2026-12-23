import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openChecks } from './dev-checks.mjs';
import { isExecutorControlAdmin } from './dev-worker.mjs';
import {
  engineeringProfile,
  engineeringCheck,
  engineeringCheckWindowMs,
  validEngineeringScope,
  validEngineeringEffect,
  engineeringArtifactDigest,
  validEngineeringTerminal,
} from './engineering-scope.mjs';
import { HttpError } from './util.mjs';

const conflict = () => {
  throw new HttpError(409, 'Пункт или разрешение приёмки изменились');
};

// Подписи оператора и независимого проверяющего охватывают весь упорядоченный список.
export function pinnedChecklist(criterion, items, completed = false) {
  const multiple = criterion.startsWith('checklist-v1:');
  let texts = [criterion];
  if (multiple) {
    try {
      texts = JSON.parse(criterion.slice('checklist-v1:'.length));
    } catch {
      conflict();
    }
    if (
      !Array.isArray(texts) ||
      texts.length < 2 ||
      texts.length > 16 ||
      criterion !== 'checklist-v1:' + JSON.stringify(texts) ||
      new Set(texts).size !== texts.length
    )
      conflict();
  }
  if (
    items.length !== texts.length ||
    texts.some(
      (text, i) =>
        typeof text !== 'string' ||
        !text.trim() ||
        items[i].num !== i + 1 ||
        items[i].text !== text ||
        ![completed, Number(completed)].includes(items[i].done),
    )
  )
    conflict();
  return multiple;
}

export function commitPinnedChecklist(db, policy, task) {
  if (!policy || (!policy.engineeringScope && !policy.criterion.startsWith('checklist-v1:'))) return;
  if (task.id !== policy.devId || !policy.operatorKey || !db.isTransaction) conflict();
  const checks = openChecks(db, (fn) => fn());
  const { checklist, checklistLegacy } = checks.view(task);
  if (checklistLegacy) conflict();
  pinnedChecklist(policy.criterion, checklist);
  const done = checklist.map((c) => c.num);
  if (!isDeepStrictEqual(checks.apply(task, { done }, policy.operatorId).done, done)) conflict();
}

function requireOperator(who, operatorId) {
  if (!who || who.via !== 'key' || !isExecutorControlAdmin(who) || who.id !== operatorId || !who.name)
    throw new HttpError(403, 'Нужен назначенный оператор приёмки');
}

function requireCounterSignature(key, policy, scope, signature) {
  const data = Buffer.from(
    JSON.stringify(['ordinary-operator-v1', policy.operatorId, policy.principal, policy.branch, scope]),
  );
  if (typeof signature !== 'string' || signature.length !== 88) conflict();
  const bytes = Buffer.from(signature, 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== signature || !verify(null, data, key, bytes)) conflict();
}

// Внутренняя операция для отдельного профиля. Оператор установлен до получения подписи.
export function openOrdinaryCheck(
  db,
  { controller, witness, operatorId, principal, branch, criterion, operatorKey, engineeringScope },
  receiptOwner = principal,
) {
  if (
    ![controller, witness].every((k) => k?.type === 'public' && k.asymmetricKeyType === 'ed25519') ||
    controller.equals(witness) ||
    (operatorKey !== undefined &&
      (operatorKey?.type !== 'public' ||
        operatorKey.asymmetricKeyType !== 'ed25519' ||
        operatorKey.equals(controller) ||
        operatorKey.equals(witness))) ||
    ![operatorId, principal, branch, criterion].every((s) => typeof s === 'string' && s.trim()) ||
    operatorId === principal
  )
    conflict();
  db.exec(`create table if not exists ordinary_check_receipt(
    claim text primary key, invocation text unique not null, task_id integer not null,
    operator text not null, payload text not null, signature blob not null, recorded_at integer not null)`);
  if (operatorKey)
    db.exec(`create table if not exists ordinary_operator_signature(
    claim text primary key,signature text not null)`);
  const checks = openChecks(db, (fn) => fn());
  const current =
    db.prepare(`select t.*, l.receipt as launch_receipt, l.consumed, n.text as report,n.created_at as report_time
    from tasks t join worker_start_receipt s on t.id=s.task_id and t.rev=s.committed_rev
      and t.project=s.project and t.assignee=s.holder and t.queue_generation=s.generation
    join ordinary_launch l on l.task_id=t.id and l.claim=s.identity and l.principal=?
    join worker_reconcile_control c on c.task_id=t.id and c.start_identity=s.identity and c.principal=l.principal
    join notes n on n.task_id=t.id and n.id=? and n.kind='report' and n.created_at>=l.consumed
      and n.id=(select max(id) from notes where task_id=t.id and kind='report')
    where t.status='doing' and t.branch=? and t.claim_id is null and t.claim_ttl is null and t.claim_expires_at is null
      and s.principal=? and t.id=? and s.queue_id=? and s.generation=? and s.attempt=? and s.identity=?
      and s.holder=? and s.committed_rev=? and s.project=? and l.invocation=? and l.consumed>0
      and l.closed is null and c.revoked_at is null and c.completion_id is null`);
  return (who, expected, approval) => {
    requireOperator(who, operatorId);
    const { scope, signature } = approval ?? {};
    if (!scope || typeof signature !== 'string' || signature.length !== 88) conflict();
    const payload = JSON.stringify(scope);
    const bytes = Buffer.from(signature, 'base64');
    if (Buffer.byteLength(payload) > 8192 || bytes.length !== 64 || bytes.toString('base64') !== signature) conflict();
    const { issuedAt, validUntil, ...binding } = scope;
    if (
      !isDeepStrictEqual(binding, expected) ||
      binding.protocol !== (engineeringScope ? engineeringCheck : 'ordinary-check-fixture-v1') ||
      (engineeringScope &&
        (!isDeepStrictEqual(binding.engineeringScope, engineeringScope) ||
          !validEngineeringEffect(binding.effect, engineeringScope, binding.artifact))) ||
      binding.criterion !== criterion ||
      binding.num !== 1 ||
      !Number.isSafeInteger(binding.reportId) ||
      binding.reportId < 1 ||
      typeof binding.commit !== 'string' ||
      typeof binding.artifact !== 'string' ||
      !/^[0-9a-f]{40}$/.test(binding.commit) ||
      !/^[0-9a-f]{64}$/.test(binding.artifact) ||
      !Number.isSafeInteger(issuedAt) ||
      !Number.isSafeInteger(validUntil) ||
      validUntil - issuedAt > (engineeringScope ? engineeringCheckWindowMs : 10000)
    )
      conflict();
    const r = binding.receipt;
    const ownTransaction = !db.isTransaction;
    if (ownTransaction) db.exec('begin immediate');
    try {
      if (!verify(null, Buffer.from(payload), witness, bytes)) conflict();
      if (operatorKey)
        requireCounterSignature(operatorKey, { operatorId, principal, branch }, scope, approval.operatorSignature);
      else if (approval.operatorSignature !== undefined) conflict();
      const row = current.get(
        principal,
        binding.reportId,
        branch,
        receiptOwner,
        r.devId,
        r.queueId,
        r.generation,
        r.attempt,
        r.claimIdentity,
        r.holder,
        r.committedRev,
        r.project,
        binding.invocation,
      );
      if (
        !row ||
        row.consumed > issuedAt ||
        row.report_time > issuedAt ||
        !isDeepStrictEqual(JSON.parse(row.launch_receipt), r) ||
        row.report !== 'ordinary-review.json sha256 ' + binding.artifact
      )
        conflict();
      const { checklist, checklistLegacy } = checks.view(row);
      if (checklistLegacy) conflict();
      const deferred = pinnedChecklist(criterion, checklist) || Boolean(engineeringScope);
      if (deferred && !operatorKey) conflict();
      const now = Date.now();
      if (issuedAt > now || validUntil <= now) conflict();
      const applied = deferred ? { done: [] } : checks.apply(row, { done: [1] }, who.name);
      if (!isDeepStrictEqual(applied.done, deferred ? [] : [1]) || Date.now() >= validUntil) conflict();
      const saved = db
        .prepare('insert into ordinary_check_receipt values(?,?,?,?,?,?,?) on conflict do nothing')
        .run(r.claimIdentity, binding.invocation, r.devId, who.id, payload, bytes, now);
      if (saved.changes !== 1) conflict();
      if (operatorKey)
        db.prepare('insert into ordinary_operator_signature values(?,?)').run(
          r.claimIdentity,
          approval.operatorSignature,
        );
      if (ownTransaction) db.exec('commit');
      return { applied };
    } catch (error) {
      if (ownTransaction) db.exec('rollback');
      throw error;
    }
  };
}

// Политика изолированного оператора задаётся отдельно от запроса и от ключей доказательств.
export function openPinnedOrdinaryCheck(db, keys, policy, receiptOwner) {
  const {
    operatorId,
    principal,
    branch,
    criterion,
    devId,
    project,
    queueId,
    generation,
    attempt,
    baseRev,
    invocation,
    commit,
    artifact,
    operatorKey,
    engineeringScope,
  } = policy;
  if (
    !keys ||
    (engineeringScope &&
      (!operatorKey ||
        !validEngineeringScope(
          engineeringScope,
          { project, branch, generation, attempt, invocation, executorId: policy.executorId },
          devId,
        ) ||
        commit !== engineeringScope.sourceCommit)) ||
    ![devId, generation, attempt, baseRev].every((n) => Number.isSafeInteger(n) && n > 0) ||
    ![project, queueId, invocation, commit].every((s) => typeof s === 'string' && s.trim()) ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    (operatorKey === undefined
      ? typeof artifact !== 'string' || !/^[a-f0-9]{64}$/.test(artifact)
      : artifact !== undefined)
  )
    conflict();
  const apply = openOrdinaryCheck(
    db,
    {
      operatorKey,
      controller: keys.controller,
      witness: keys.witness,
      operatorId,
      principal,
      branch,
      criterion,
      engineeringScope,
    },
    receiptOwner,
  );
  db.exec(`create table if not exists ordinary_check_policy(
    invocation text primary key,queue_id text not null,attempt integer not null,policy text not null,
    unique(queue_id,attempt));
    create table if not exists ordinary_check_invalidated(invocation text primary key)`);
  for (const action of ['insert', 'update', 'delete']) {
    const ref = action === 'insert' ? 'new' : 'old';
    db.exec(`create trigger if not exists ordinary_check_after_${action} after ${action} on checks begin
      insert or ignore into ordinary_check_invalidated
      select invocation from ordinary_check_receipt where task_id=${ref}.task_id;
    end`);
  }
  const pin = JSON.stringify({
    operatorId,
    principal,
    branch,
    criterion,
    devId,
    project,
    queueId,
    generation,
    attempt,
    baseRev,
    invocation,
    commit,
    artifact,
    operatorKey: operatorKey && keyId(operatorKey),
    controller: keyId(keys.controller),
    witness: keyId(keys.witness),
    ...(engineeringScope && { engineeringScope }),
  });
  db.prepare(
    `insert into ordinary_check_policy
    select ?,?,?,? where not exists(select 1 from ordinary_launch where invocation=? or
      (task_id=? and json_extract(receipt,'$.queueId')=? and json_extract(receipt,'$.attempt')=?))
    on conflict do nothing`,
  ).run(invocation, queueId, attempt, pin, invocation, devId, queueId, attempt);
  if (db.prepare('select policy from ordinary_check_policy where invocation=?').get(invocation)?.policy !== pin)
    conflict();
  const read = db.prepare('select receipt from ordinary_launch where task_id=? and principal=? and invocation=?');
  return (who, id, approval) => {
    requireOperator(who, operatorId);
    if (id !== String(devId)) conflict();
    const row = read.get(devId, principal, invocation);
    if (!row) conflict();
    const receipt = JSON.parse(row.receipt);
    if (
      receipt.devId !== devId ||
      receipt.project !== project ||
      receipt.queueId !== queueId ||
      receipt.generation !== generation ||
      receipt.attempt !== attempt ||
      receipt.committedRev !== baseRev + 1
    )
      conflict();
    // В транзакции apply повторно сравнивает всю квитанцию и проверяет последний отчёт.
    return apply(
      who,
      {
        protocol: engineeringScope ? engineeringCheck : 'ordinary-check-fixture-v1',
        receipt,
        invocation,
        reportId: approval.scope?.reportId,
        commit,
        artifact: operatorKey ? approval.scope?.artifact : artifact,
        num: 1,
        criterion,
        ...(engineeringScope && { engineeringScope, effect: approval.scope?.effect }),
      },
      approval,
    );
  };
}

const keyId = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64');

// Проверяется и после перезапуска без маршрута оператора, под блокировкой терминальной записи.
export function checkPinnedAcceptance(db, keys, binding, record) {
  if (!db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_check_policy'").get()) {
    if (record.acceptedCheck) conflict();
    return;
  }
  const r = binding.start;
  const rows = db
    .prepare('select policy from ordinary_check_policy where invocation=? or (queue_id=? and attempt=?)')
    .all(record.invocation, r.queueId, r.attempt);
  if (!rows.length) conflict();
  const pin = JSON.parse(rows[0].policy);
  if (
    rows.length !== 1 ||
    pin.invocation !== record.invocation ||
    pin.queueId !== r.queueId ||
    pin.attempt !== r.attempt ||
    pin.generation !== r.generation ||
    pin.project !== r.project ||
    pin.devId !== r.devId ||
    pin.baseRev + 1 !== r.committedRev ||
    pin.principal !== binding.principal ||
    pin.controller !== keyId(keys.controller) ||
    pin.witness !== keyId(keys.witness)
  )
    conflict();
  const complete = record.outcome === 'success';
  if (record.artifact?.sourceCommit !== pin.commit || !Array.isArray(record.artifact.changes)) conflict();
  const actual = createHash('sha256').update(JSON.stringify(record.artifact)).digest('hex');
  if (
    pin.engineeringScope &&
    (!validEngineeringTerminal(record, pin.engineeringScope) ||
      (complete && engineeringArtifactDigest(record.artifact, pin.engineeringScope) !== actual))
  )
    conflict();
  const latest = db
    .prepare("select id,text,created_at from notes where task_id=? and kind='report' order by id desc limit 1")
    .get(r.devId);
  if (
    latest?.id !== binding.reportId ||
    latest.text !== 'ordinary-review.json sha256 ' + actual ||
    latest.created_at > record.issuedAt
  )
    conflict();
  if (db.prepare('select 1 from ordinary_check_invalidated where invocation=?').get(record.invocation)) conflict();
  const items = db
    .prepare(
      `select k.num,k.text,k.done from checks k join tasks t on t.id=k.task_id
    where t.id=? and t.branch=? and k.removed_at is null order by k.position,k.num`,
    )
    .all(r.devId, pin.branch);
  pinnedChecklist(
    pin.criterion,
    items,
    complete && !pin.engineeringScope && !pin.criterion.startsWith('checklist-v1:'),
  );
  const row = db
    .prepare('select * from ordinary_check_receipt where claim=? and invocation=? and task_id=?')
    .get(r.claimIdentity, record.invocation, r.devId);
  if (!complete) {
    // Нельзя вернуть карточку с уже подтверждённым результатом или иным остатком.
    if (
      row ||
      record.acceptedCheck !== undefined ||
      actual === pin.artifact ||
      !['partial', 'failed'].includes(record.outcome) ||
      !isDeepStrictEqual(record.remainder, {
        num: 1,
        criterion: pin.criterion,
        reason: record.outcome === 'partial' ? 'handoff' : 'local-validation-failed',
      })
    )
      conflict();
    if (pin.operatorKey) {
      const key = createPublicKey({
        type: 'spki',
        format: 'der',
        key: Buffer.from(pin.operatorKey, 'base64'),
      });
      const { invocation, outcome, remainder, issuedAt, validUntil } = record;
      requireCounterSignature(
        key,
        pin,
        {
          protocol: 'ordinary-remainder-v1',
          ...(pin.engineeringScope && { engineeringScope: pin.engineeringScope }),
          binding: record.binding,
          invocation,
          commit: pin.commit,
          artifact: actual,
          outcome,
          remainder,
          issuedAt,
          validUntil,
        },
        record.remainderSignature,
      );
    } else if (record.remainderSignature !== undefined) conflict();
    return;
  }
  if (record.remainder !== undefined || record.remainderSignature !== undefined) conflict();
  if (!row || row.operator !== pin.operatorId || !verify(null, Buffer.from(row.payload), keys.witness, row.signature))
    conflict();
  const signed = JSON.parse(row.payload);
  const { issuedAt, validUntil, ...scope } = signed;
  if (pin.operatorKey) {
    const key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(pin.operatorKey, 'base64') });
    const saved = db.prepare('select signature from ordinary_operator_signature where claim=?').get(r.claimIdentity);
    requireCounterSignature(key, pin, signed, saved?.signature);
  }
  const digest = pin.operatorKey ? scope.artifact : pin.artifact;
  if (
    row.recorded_at < issuedAt ||
    row.recorded_at >= validUntil ||
    row.recorded_at > record.issuedAt ||
    !isDeepStrictEqual(scope, {
      protocol: pin.engineeringScope ? engineeringCheck : 'ordinary-check-fixture-v1',
      receipt: r,
      invocation: record.invocation,
      reportId: binding.reportId,
      commit: pin.commit,
      artifact: digest,
      num: 1,
      criterion: pin.criterion,
      ...(pin.engineeringScope && { engineeringScope: pin.engineeringScope, effect: record.effect }),
    }) ||
    !isDeepStrictEqual(record.acceptedCheck, scope) ||
    actual !== digest
  )
    conflict();
}
