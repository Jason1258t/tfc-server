import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { openDev } from '../pack-server/lib/dev.mjs';
import { readAuthorityClosureReceipt } from '../pack-server/lib/authority-closure-receipt.mjs';

// Вызывается только после настоящего writer commit; positive closure/evidence здесь не создаются.
export function exerciseWrittenClosure({ dir, id, kind, request, completionId, paired, expected }) {
  const filename = join(dir, 'dev.db'),
    who = { via: 'key', role: 'authority', id: 'authority:closure-fixture' };
  const body = { schema: 1, request, completionId };
  let db = new DatabaseSync(filename);
  const read = () => readAuthorityClosureReceipt(db, id, kind, body, who);
  try {
    const result = read();
    if (expected) assert.deepEqual(result, expected);
    assert.equal(result.kind, kind);
    assert.equal(result.taskId, id);
    assert.deepEqual(result.verifiedRequest, request);
    db.close();
    db = new DatabaseSync(filename);
    assert.deepEqual(read(), result);
    // Новая реальная конфигурация ключей reader не переименовывает исторические подписи.
    const rotated = openDev(dir, {
      ...paired,
      ordinaryEvidenceKeys: {
        controller: generateKeyPairSync('ed25519').publicKey,
        witness: generateKeyPairSync('ed25519').publicKey,
      },
      ordinaryCheckPolicy: undefined,
      attestAdmissionPair: undefined,
    });
    rotated.close();
    assert.deepEqual(read(), result);
    const latest = db.prepare('select identity from worker_start_receipt where task_id=?').get(id);
    const task = db.prepare('select rev from tasks where id=?').get(id);
    // Только текущий контекст заменяется после writer commit; closure/evidence остаются нетронутыми.
    try {
      db.prepare('update worker_start_receipt set identity=? where task_id=?').run(randomUUID(), id);
      db.prepare('update tasks set rev=rev+1 where id=?').run(id);
      db.close();
      db = new DatabaseSync(filename);
      assert.deepEqual(read(), result);
    } finally {
      db.prepare('update worker_start_receipt set identity=? where task_id=?').run(latest.identity, id);
      db.prepare('update tasks set rev=? where id=?').run(task.rev, id);
    }

    for (const sql of [
      "update ordinary_launch set closed='unused'",
      "update ordinary_evidence set payload=payload || ' '",
      "update worker_reconcile_control set claim_digest='corrupt-negative'",
    ]) {
      // Только отрицательные вмешательства после успешного чтения; rollback восстанавливает writer rows.
      db.exec('begin immediate');
      try {
        db.exec(sql);
        assert.throws(read, { status: 409 });
      } finally {
        db.exec('rollback');
      }
      assert.deepEqual(read(), result);
    }
    return result;
  } finally {
    db.close();
  }
}
