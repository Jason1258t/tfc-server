import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, createPublicKey } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openOrdinaryEvidence } from '../pack-server/lib/ordinary-evidence-ledger.mjs';

test('Раздельные подписи, однократное связывание и восстановление SQLite', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, 'dev.db');
  let db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const [a, b, runner] = Array.from({ length: 3 }, () => generateKeyPairSync('ed25519'));
  const keys = { controller: a.publicKey, witness: b.publicKey };
  assert.throws(() => openOrdinaryEvidence(db, { ...keys, witness: createPublicKey(a.privateKey) }));
  let ledger = openOrdinaryEvidence(db, keys);
  const binding = { completionId: randomUUID(), start: { claimIdentity: randomUUID() }, reportId: 3 };
  const shared = {
    binding,
    invocation: randomUUID(),
    issuedAt: Date.now(),
    validUntil: Date.now() + 30000,
    outcome: 'success',
  };
  function put(source, key, fields, role = source) {
    const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source, record: { ...shared, ...fields } });
    return ledger.append(role, payload, sign(null, Buffer.from(payload), key.privateKey));
  }
  const c = { released: true, exclusiveTerminal: true };
  const w = { noIrreversibleEffect: true, acceptance: 'verified', requiredDelivery: 'verified' };
  assert.equal(put('controller', a, c), true);
  assert.equal(put('controller', a, c), false);
  assert.throws(() => put('controller', a, { ...c, outcome: 'failed' }));
  assert.throws(() => put('witness', a, w));
  assert.throws(() => put('witness', runner, w));
  assert.throws(() => put('controller', b, w, 'witness'));
  assert.throws(() => put('witness', b, { ...w, validUntil: Date.now() + 90000 }));
  assert.equal(ledger.verify(binding), null);
  db.close();
  db = new DatabaseSync(file);
  ledger = openOrdinaryEvidence(db, keys);
  assert.equal(put('witness', b, w), true);
  assert.throws(() => put('witness', b, { ...w, binding: { ...binding, completionId: randomUUID() } }));
  assert.equal(ledger.verify(binding).kind, 'accepted');
  assert.equal(ledger.verify({ ...binding, reportId: 4 }), null);
  assert.equal(openOrdinaryEvidence(db, { ...keys, witness: runner.publicKey }).verify(binding), null);
  db.exec("update ordinary_evidence set payload='{}' where role='witness'");
  assert.equal(ledger.verify(binding), null);
});
