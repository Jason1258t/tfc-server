import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import {
  engineeringArtifactDigest, validEngineeringTerminal, evidencePayloadLimit, pairedBodyLimit,
  ENGINEERING_FILE_BYTES, ENGINEERING_DOCUMENT_BYTES, ENGINEERING_EVIDENCE_PAYLOAD_BYTES, ENGINEERING_EVIDENCE_BYTES,
} from '../pack-server/lib/engineering-scope.mjs';
const hash = (x) => createHash('sha256').update(x).digest('hex');
const scope = { sourceCommit: 'a'.repeat(40) };
const change = (i, content) => ({ file: `src/file${i}.mjs`, before: 'b'.repeat(64), after: hash(content), content });
const artifact = (...changes) => ({ sourceCommit: scope.sourceCommit, changes });
const full = 'x'.repeat(ENGINEERING_FILE_BYTES);
test('engineering raw file, aggregate, count and escaped document caps', () => {
  const valid = artifact(change(0, full), change(1, full), change(2, full));
  assert.equal(engineeringArtifactDigest(valid, scope), hash(JSON.stringify(valid)));
  assert.equal(engineeringArtifactDigest(artifact(change(0, full+'x')), scope), null);
  assert.equal(engineeringArtifactDigest(artifact(change(0, full),change(1, full),change(2, full),change(3,'x')), scope), null);
  assert.equal(engineeringArtifactDigest(artifact(...Array.from({length:7},(_,i)=>change(i,'x'))), scope), null);
  assert.equal(engineeringArtifactDigest(artifact(change(0,'é'.repeat(32769))), scope), null);
  const escaped = artifact(change(0,'\0'.repeat(65536)),change(1,'\0'.repeat(65536)));
  assert.ok(Buffer.byteLength(JSON.stringify(escaped)) > ENGINEERING_DOCUMENT_BYTES);
  assert.equal(engineeringArtifactDigest(escaped, scope), null);
  const failed = { outcome:'failed', noIrreversibleEffect:true, artifact: artifact(change(0,full)) };
  assert.equal(validEngineeringTerminal(failed,scope),true);
  assert.equal(validEngineeringTerminal({...failed,artifact:artifact()},scope),true);
  assert.equal(validEngineeringTerminal({...failed,artifact:escaped},scope),false);
});
test('large signed envelope only exact engineering witness path, legacy remains 16 KiB', () => {
  const engineering={request:{profileId:'bounded-engineering-v1'}}, docs={request:{profileId:'bounded-docs-v1'}};
  assert.equal(evidencePayloadLimit(scope,'witness'),ENGINEERING_EVIDENCE_PAYLOAD_BYTES);
  assert.equal(evidencePayloadLimit(scope,'controller'),16384);
  assert.equal(evidencePayloadLimit(null,'witness'),16384);
  assert.equal(pairedBodyLimit(engineering,'reconciliation-stop-evidence'),ENGINEERING_EVIDENCE_BYTES);
  assert.equal(pairedBodyLimit(engineering,'reconciliation-evidence'),ENGINEERING_EVIDENCE_BYTES);
  assert.equal(pairedBodyLimit(engineering,'reconciliation-arm'),16384);
  assert.equal(pairedBodyLimit(docs,'reconciliation-evidence'),16384);
});
