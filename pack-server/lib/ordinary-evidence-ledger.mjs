import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { verify } from 'node:crypto';
import { checkPinnedAcceptance } from './ordinary-check-approval.mjs';
import { evidencePayloadLimit, validEngineeringTerminal } from './engineering-scope.mjs';
import { ordinaryTerminalVerifier } from './ordinary-terminal-proof.mjs';

const roles = ['controller', 'witness'];
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const invalid = () => {
  throw new Error('Свидетельство отклонено');
};

// Только явное подключение в изолированном контуре. db открывает ту же dev.db, что и Pack.
// Доверенные открытые ключи задаются до приёма данных и не передаются в сообщении.
export function openOrdinaryEvidence(db, { controller, witness }, engineeringScope, returnEngineeringStopped) {
  const keys = { controller, witness };
  if (
    ![controller, witness].every((k) => k?.type === 'public' && k.asymmetricKeyType === 'ed25519') ||
    controller.equals(witness)
  )
    invalid();
  db.exec(`create table if not exists ordinary_evidence (
    completion text not null, role text not null, claim text not null, invocation text not null,
    payload text not null, signature blob not null, primary key(completion,role),
    unique(claim,role), unique(invocation,role)
  )`);
  const get = db.prepare('select payload,signature from ordinary_evidence where completion=? and role=?');
  const insert = db.prepare(
    'insert into ordinary_evidence values(?,?,?,?,?,?) on conflict(completion,role) do nothing',
  );
  function decode(role, payload, signature, historical = false) {
    if (
      !roles.includes(role) ||
      typeof payload !== 'string' ||
      Buffer.byteLength(payload) > evidencePayloadLimit(engineeringScope, role) ||
      !(signature instanceof Uint8Array) ||
      signature.length !== 64 ||
      !verify(null, Buffer.from(payload), keys[role], signature)
    )
      invalid();
    const { protocol, source, record } = JSON.parse(payload);
    if (
      protocol !== 'ocw-ordinary-v1' ||
      source !== role ||
      !uuid(record?.binding?.completionId) ||
      !uuid(record.binding.start?.claimIdentity) ||
      !uuid(record.invocation) ||
      !Number.isSafeInteger(record.issuedAt) ||
      record.issuedAt > Date.now() ||
      !Number.isSafeInteger(record.validUntil) ||
      (!historical && record.validUntil <= Date.now()) ||
      record.validUntil <= record.issuedAt ||
      record.validUntil - record.issuedAt > 45000
    )
      invalid();
    return record;
  }
  function read(role, id) {
    const row = get.get(id, role);
    if (!row) return null;
    return decode(role, row.payload, row.signature);
  }
  const policy = ordinaryTerminalVerifier(
    (id) => read('controller', id),
    (id) => read('witness', id),
    (binding, record) => Boolean(engineeringScope && validEngineeringTerminal(record, engineeringScope)),
  );
  function verified(binding) {
    const proof = policy(binding);
    if (!proof) return null;
    const witness = read('witness', binding.completionId);
    checkPinnedAcceptance(db, keys, binding, witness);
    const controllerRecord = read('controller', binding.completionId);
    return {
      ...proof,
      invocation: witness.invocation,
      earliestStatement: Math.min(controllerRecord.issuedAt, witness.issuedAt),
    };
  }
  function verifiedAcceptedRecovery(binding, control) {
    // At revocation the original immutable acceptance had to be fresh. Later
    // recovery requires new independent effect/physical proof; this read does
    // not refresh or rewrite the old signatures.
    if (!engineeringScope || !Number.isSafeInteger(control.revoked_at)) invalid();
    const records = {};
    for (const role of roles) {
      const row = get.get(binding.completionId, role);
      if (!row) invalid();
      const record = decode(role,row.payload,row.signature,true);
      if (record.issuedAt > control.revoked_at || record.validUntil <= control.revoked_at) invalid();
      records[role] = record;
    }
    const proof = ordinaryTerminalVerifier(
      () => records.controller, () => records.witness,
      (b,r) => validEngineeringTerminal(r,engineeringScope), () => control.revoked_at,
    )(binding);
    if (proof?.kind !== 'accepted' || proof.deliverySatisfied !== true) invalid();
    checkPinnedAcceptance(db, keys, binding, records.witness);
    return { ...proof, invocation:records.witness.invocation,
      earliestStatement:Math.min(records.controller.issuedAt,records.witness.issuedAt), witness:records.witness };
  }
  function append(role, payload, signature) {
    const record = decode(role, payload, signature);
    const id = record.binding.completionId;
    const result = insert.run(id, role, record.binding.start.claimIdentity, record.invocation, payload, signature);
    if (!result.changes && get.get(id, role).payload !== payload) invalid();
    return result.changes === 1;
  }
  function closeStopped(binding) {
    const proof = verified(binding);
    if (!proof || (engineeringScope && proof.kind !== 'releasable')) invalid();
    const row = db.prepare('select * from ordinary_launch where claim=?').get(binding.start.claimIdentity);
    if (
      !row ||
      row.principal !== binding.principal ||
      row.invocation !== proof.invocation ||
      proof.earliestStatement < row.consumed ||
      !Number.isSafeInteger(row.consumed) ||
      row.consumed <= 0 ||
      !isDeepStrictEqual(JSON.parse(row.receipt), binding.start)
    )
      invalid();
    const closed = db
      .prepare(
        `update ordinary_launch set closed='stopped' where claim=? and closed is null
      and exists(select 1 from worker_reconcile_control where task_id=? and start_identity=? and revoked_at is not null)`,
      )
      .run(row.claim, row.task_id, row.claim);
    if (closed.changes !== 1 && row.closed !== 'stopped') invalid();
    // An engineering stop is a truthful no-effect return, never a successful task.
    // The callback owns the same transaction so status/closure/evidence roll back together.
    if (engineeringScope && closed.changes === 1) {
      if (!db.isTransaction || typeof returnEngineeringStopped !== 'function') invalid();
      returnEngineeringStopped(
        binding,
        proof,
        Math.min(read('controller', binding.completionId).validUntil, read('witness', binding.completionId).validUntil),
      );
    }
  }
  function publishStopped({ source, payload, signature, claimIdentity }, principal, validateBinding) {
    try {
      if (typeof signature !== 'string' || signature.length !== 88) invalid();
      const bytes = Buffer.from(signature, 'base64');
      if (bytes.toString('base64') !== signature) invalid();
      const row = db.prepare('select * from ordinary_launch where claim=?').get(claimIdentity);
      if (
        !row ||
        row.principal !== principal ||
        !Number.isSafeInteger(row.consumed) ||
        row.consumed <= 0 ||
        ![null, 'stopped'].includes(row.closed)
      )
        invalid();
      const historical = row.closed === 'stopped';
      const record = decode(source, payload, bytes, historical);
      const binding = record.binding;
      if (
        binding.principal !== principal ||
        !isDeepStrictEqual(binding.start, JSON.parse(row.receipt)) ||
        record.invocation !== row.invocation ||
        record.issuedAt < row.consumed
      )
        invalid();
      validateBinding(binding, historical);
      if (historical) {
        for (const role of roles) {
          const stored = get.get(binding.completionId, role);
          if (
            !stored ||
            (role === source && (stored.payload !== payload || !Buffer.from(stored.signature).equals(bytes)))
          )
            invalid();
          const saved = decode(role, stored.payload, stored.signature, true);
          if (!isDeepStrictEqual(saved.binding, binding) || saved.invocation !== row.invocation) invalid();
        }
        return { stop: { state: 'stopped', claimIdentity, invocation: row.invocation } };
      }
      const peer = source === 'controller' ? 'witness' : 'controller';
      const previous = db
        .prepare('select completion from ordinary_evidence where claim=? and role=?')
        .get(claimIdentity, peer);
      if (previous && previous.completion !== binding.completionId) invalid();
      append(source, payload, bytes);
      if (previous) {
        if (!verified(binding)) invalid();
        closeStopped(binding);
      }
      return {
        stop: { state: previous ? 'stopped' : 'evidence-pending', claimIdentity, invocation: row.invocation },
      };
    } catch {
      throw new HttpError(
        409,
        'Остановка не подтверждена; неизменяемые просроченные свидетельства требуют ручной проверки',
      );
    }
  }
  return {
    append,
    verifiedAcceptedRecovery,
    publishStopped,
    // Вызывается внутри BEGIN IMMEDIATE после сверки действующей квитанции запуска.
    publish({ source, payload, signature }, principal, start, fence) {
      try {
        if (typeof signature !== 'string' || signature.length !== 88) invalid();
        const bytes = Buffer.from(signature, 'base64');
        if (bytes.toString('base64') !== signature) invalid();
        const record = decode(source, payload, bytes);
        const row = db
          .prepare(
            `select l.invocation,l.receipt,l.consumed,n.id as report
          from ordinary_launch l join worker_reconcile_control c
          on c.task_id=l.task_id and c.start_identity=l.claim and c.principal=l.principal
          join notes n on n.task_id=l.task_id and n.kind='report' and n.created_at>=l.consumed
          where l.task_id=? and l.claim=? and l.principal=? and l.consumed>0 and l.closed is null
          and c.revoked_at is null and c.completion_id is null order by n.id desc limit 1`,
          )
          .get(start.devId, start.claimIdentity, principal);
        const binding = {
          principal,
          start,
          completionId: record.binding.completionId,
          fence,
          reportId: row?.report,
        };
        if (
          !row ||
          row.invocation !== record.invocation ||
          record.issuedAt < row.consumed ||
          !isDeepStrictEqual(JSON.parse(row.receipt), start) ||
          !isDeepStrictEqual(binding, record.binding)
        )
          invalid();
        const peer = source === 'controller' ? 'witness' : 'controller';
        const previous = db
          .prepare('select completion from ordinary_evidence where claim=? and role=?')
          .get(start.claimIdentity, peer);
        if (previous && previous.completion !== binding.completionId) invalid();
        append(source, payload, bytes);
        const proof = verified(binding);
        if (previous && !proof) invalid();
        const validUntil = proof && Math.min(record.validUntil, read(peer, binding.completionId).validUntil);
        return { binding, proof, validUntil };
      } catch {
        throw new HttpError(409, 'Свидетельство не подтверждено');
      }
    },
    confirmStopped(binding) {
      db.exec('begin immediate');
      try {
        closeStopped(binding);
        db.exec('commit');
      } catch (error) {
        db.exec('rollback');
        throw error;
      }
    },
    verify(binding) {
      try {
        return verified(binding);
      } catch {
        return null;
      }
    },
  };
}
