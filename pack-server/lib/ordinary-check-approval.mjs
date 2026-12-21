import { verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openChecks } from './dev-checks.mjs';
import { isExecutorControlAdmin } from './dev-worker.mjs';
import { HttpError } from './util.mjs';

const conflict = () => {
  throw new HttpError(409, 'Пункт или разрешение приёмки изменились');
};

// Внутренняя операция для отдельного профиля. Оператор установлен до получения подписи.
export function openOrdinaryCheck(db, { controller, witness, operatorId, principal, branch, criterion }) {
  if (
    ![controller, witness].every((k) => k?.type === 'public' && k.asymmetricKeyType === 'ed25519') ||
    controller.equals(witness) ||
    ![operatorId, principal, branch, criterion].every((s) => typeof s === 'string' && s.trim()) ||
    operatorId === principal
  )
    conflict();
  db.exec(`create table if not exists ordinary_check_receipt(
    claim text primary key, invocation text unique not null, task_id integer not null,
    operator text not null, payload text not null, signature blob not null, recorded_at integer not null)`);
  const checks = openChecks(db, (fn) => fn());
  const current =
    db.prepare(`select t.*, l.receipt as launch_receipt, l.consumed, n.text as report,n.created_at as report_time
    from tasks t join worker_start_receipt s on t.id=s.task_id and t.rev=s.committed_rev
      and t.project=s.project and t.assignee=s.holder and t.queue_generation=s.generation
    join ordinary_launch l on l.task_id=t.id and l.claim=s.identity and l.principal=s.principal
    join worker_reconcile_control c on c.task_id=t.id and c.start_identity=s.identity and c.principal=s.principal
    join notes n on n.task_id=t.id and n.id=? and n.kind='report' and n.created_at>=l.consumed
      and n.id=(select max(id) from notes where task_id=t.id and kind='report')
    where t.status='doing' and t.branch=? and t.claim_id is null and t.claim_ttl is null and t.claim_expires_at is null
      and s.principal=? and t.id=? and s.queue_id=? and s.generation=? and s.attempt=? and s.identity=?
      and s.holder=? and s.committed_rev=? and s.project=? and l.invocation=? and l.consumed>0
      and l.closed is null and c.revoked_at is null and c.completion_id is null`);
  return (who, expected, approval) => {
    if (!who || who.via !== 'key' || !isExecutorControlAdmin(who) || who.id !== operatorId || !who.name)
      throw new HttpError(403, 'Нужен назначенный оператор приёмки');
    const { scope, signature } = approval ?? {};
    if (!scope || typeof signature !== 'string' || signature.length !== 88) conflict();
    const payload = JSON.stringify(scope);
    const bytes = Buffer.from(signature, 'base64');
    if (Buffer.byteLength(payload) > 8192 || bytes.length !== 64 || bytes.toString('base64') !== signature) conflict();
    const { issuedAt, validUntil, ...binding } = scope;
    if (
      !isDeepStrictEqual(binding, expected) ||
      binding.protocol !== 'ordinary-check-fixture-v1' ||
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
      validUntil - issuedAt > 10000
    )
      conflict();
    const r = binding.receipt;
    db.exec('begin immediate');
    try {
      if (!verify(null, Buffer.from(payload), witness, bytes)) conflict();
      const row = current.get(
        binding.reportId,
        branch,
        principal,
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
      if (
        checklistLegacy ||
        checklist.length !== 1 ||
        checklist[0].num !== 1 ||
        checklist[0].text !== criterion ||
        checklist[0].done
      )
        conflict();
      const now = Date.now();
      if (issuedAt > now || validUntil <= now) conflict();
      const saved = db
        .prepare('insert into ordinary_check_receipt values(?,?,?,?,?,?,?) on conflict do nothing')
        .run(r.claimIdentity, binding.invocation, r.devId, who.id, payload, bytes, now);
      if (saved.changes !== 1) conflict();
      const applied = checks.apply(row, { done: [1] }, who.name);
      if (!isDeepStrictEqual(applied.done, [1]) || Date.now() >= validUntil) conflict();
      db.exec('commit');
      return { applied };
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  };
}
