import { isDeepStrictEqual } from 'node:util';
import { verify } from 'node:crypto';
import { ordinaryTerminalVerifier } from './ordinary-terminal-proof.mjs';

const roles = ['controller', 'witness'];
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const invalid = () => {
  throw new Error('Свидетельство отклонено');
};

// Только явное подключение в изолированном контуре. db открывает ту же dev.db, что и Pack.
// Доверенные открытые ключи задаются до приёма данных и не передаются в сообщении.
export function openOrdinaryEvidence(db, { controller, witness }) {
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
  function decode(role, payload, signature) {
    if (
      !roles.includes(role) ||
      typeof payload !== 'string' ||
      Buffer.byteLength(payload) > 16384 ||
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
      record.validUntil <= Date.now() ||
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
  );
  function verified(binding) {
    const proof = policy(binding);
    if (!proof) return null;
    const witness = read('witness', binding.completionId);
    const controllerRecord = read('controller', binding.completionId);
    return {
      ...proof,
      invocation: witness.invocation,
      earliestStatement: Math.min(controllerRecord.issuedAt, witness.issuedAt),
    };
  }
  return {
    append(role, payload, signature) {
      const record = decode(role, payload, signature);
      const id = record.binding.completionId;
      const result = insert.run(id, role, record.binding.start.claimIdentity, record.invocation, payload, signature);
      if (!result.changes && get.get(id, role).payload !== payload) invalid();
      return result.changes === 1;
    },
    confirmStopped(binding) {
      db.exec('begin immediate');
      try {
        const proof = verified(binding);
        if (!proof) invalid();
        const row = db.prepare('select * from ordinary_launch where claim=?').get(binding.start.claimIdentity);
        if (
          !row ||
          row.principal !== binding.principal ||
          row.invocation !== proof.invocation ||
          proof.earliestStatement < row.consumed ||
          !row.consumed ||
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
