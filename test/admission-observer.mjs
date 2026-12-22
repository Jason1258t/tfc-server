// Изолированная БД теста. Свидетель видит только уже зафиксированное состояние.
// Закрытый ключ создаётся в отдельном процессе и не передаётся родителю.
import { fork } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(import.meta.url);
export async function observer(t, dir, policy) {
  const child = fork(file, [dir, JSON.stringify(policy)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => {
    child.kill();
  });
  const [pem] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  return {
    key: createPublicKey(pem),
    async stop() {
      const done = once(child, 'exit');
      child.kill();
      await done;
    },
    sign(message) {
      const name = join(dir, randomUUID());
      const until = Date.now() + 3000;
      child.send({ message, name });
      while (!existsSync(name)) {
        if (Date.now() > until) throw Error('Нет ответа свидетеля');
        Atomics.wait(wait, 0, 0, 3);
      }
      const proof = readFileSync(name);
      unlinkSync(name);
      return proof;
    },
  };
}

if (process.argv[1] === file && process.send) {
  const p = JSON.parse(process.argv[3]);
  const db = new DatabaseSync(join(process.argv[2], 'dev.db'), { readOnly: true });
  const path = join(process.argv[2], 'fixture-observer.pem');
  if (!existsSync(path))
    writeFileSync(path, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      mode: 0o600,
      flag: 'wx',
    });
  const privateKey = createPrivateKey(readFileSync(path));
  const key = { privateKey, publicKey: createPublicKey(privateKey) };
  process.send(key.publicKey.export({ format: 'pem', type: 'spki' }));
  process.on('message', ({ message, name }) => {
    const temp = name + '.tmp';
    db.exec('begin');
    let ok = false;
    try {
      ok = observe(JSON.parse(message));
    } finally {
      db.exec('rollback');
    }
    writeFileSync(temp, ok ? sign(null, Buffer.from(message), key.privateKey) : Buffer.alloc(0));
    renameSync(temp, name);
  });
  function observe([version, scope, phase, binding, issued]) {
    const r = binding.start;
    if (
      version !== 'ocw-admission-pair-v1' ||
      Date.now() - issued > 5000 ||
      scope[0] !== p.admission ||
      binding.principal !== p.principal ||
      r.devId !== p.devId ||
      r.project !== p.project ||
      r.queueId !== p.queueId ||
      r.generation !== p.generation ||
      r.attempt !== p.attempt ||
      r.claimIdentity !== p.claimIdentity ||
      scope[10] !== p.invocation ||
      binding.stateVersion !== p.stateVersion
    )
      return false;
    const task = db.prepare('select * from tasks where id=?').get(p.devId);
    if (task.project !== p.project || task.queue_generation !== p.generation || task.claim_id) return false;
    const active = db.prepare('select * from ordinary_launch where task_id=? and closed is null').get(p.devId);
    if (phase === 'start')
      return !active && task.status === 'queued' && task.rev === p.baseRev && task.worker_may_take === 1;
    if (
      !active ||
      active.claim !== r.claimIdentity ||
      active.principal !== p.principal ||
      active.invocation !== p.invocation ||
      task.status !== 'doing' ||
      task.rev !== r.committedRev ||
      active.receipt !== JSON.stringify(r)
    )
      return false;
    const auth = db.prepare('select * from task_admissions where identity=?').get(active.claim);
    if (auth.digest !== binding.admissionDigest || auth.state_version !== binding.stateVersion) return false;
    if (phase === 'consume') return !active.consumed;
    const control = db.prepare('select * from worker_reconcile_control where start_identity=?').get(active.claim);
    return (
      phase === 'terminal' &&
      active.consumed > 0 &&
      control.principal === p.principal &&
      !control.revoked_at &&
      control.completion_id === binding.completionId &&
      control.expires_at > Date.now() &&
      db
        .prepare('select count(*) n from ordinary_evidence where claim=? and completion=? and invocation=?')
        .get(active.claim, binding.completionId, p.invocation).n === 2
    );
  }
}
