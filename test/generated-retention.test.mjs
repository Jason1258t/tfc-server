import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planGeneratedRetention } from '../pack-server/lib/generated-retention.mjs';
const builds = Array.from({ length: 8 }, (_, i) => ({
  id: String(i),
  completedAt: new Date(i * 1000).toISOString(),
  verifiedTerminal: true,
  verifiedManifest: true,
  exclusiveOwnership: true,
  allocatedBytes: 512,
}));
const input = {
  builds,
  current: '0',
  history: [{ id: '0' }, { id: '1' }],
  pinned: ['2'],
  inputs: ['3'],
  referencesComplete: true,
};
test('current, actual activation rollback, pinned, inputs and latest distinct builds survive', () => {
  const p = planGeneratedRetention(input);
  assert.deepEqual(
    p.entries.filter((e) => e.action === 'candidate').map((e) => e.id),
    ['4'],
  );
  assert.equal(p.candidateAllocatedBytes, 512);
  assert.equal(p.bytesReclaimed, 0);
  assert.equal(p.applyAllowed, false);
});
test('unknown receipt and incomplete admission evidence fail closed', () => {
  assert.ok(
    planGeneratedRetention({
      ...input,
      referencesComplete: false,
    }).entries.every((e) => e.action === 'hold'),
  );
  const changed = builds.map((b) => (b.id === '4' ? { ...b, verifiedTerminal: false } : b));
  assert.equal(planGeneratedRetention({ ...input, builds: changed }).entries.find((e) => e.id === '4').action, 'hold');
});
test('plan digest is deterministic and covers protection changes', () => {
  assert.equal(planGeneratedRetention(input).sha256, planGeneratedRetention(input).sha256);
  assert.notEqual(planGeneratedRetention(input).sha256, planGeneratedRetention({ ...input, pinned: ['5'] }).sha256);
});

test('rollback follows the last distinct activation, matching store.setCurrent', () => {
  const plan = planGeneratedRetention({
    ...input,
    history: [{ id: '4' }, { id: '1' }, { id: '0' }, { id: '0' }],
  });
  assert.ok(plan.entries.find((e) => e.id === '1').reasons.includes('activation-rollback'));
  assert.equal(plan.entries.find((e) => e.id === '4').action, 'candidate');
});

test('current outside the latest three is an additional hold; overlap does not displace a recent build', () => {
  const oldCurrent = planGeneratedRetention(input);
  for (const id of ['0', '5', '6', '7']) assert.equal(oldCurrent.entries.find((e) => e.id === id).action, 'hold');
  const recentCurrent = planGeneratedRetention({ ...input, current: '7' });
  assert.deepEqual(
    recentCurrent.entries.filter((e) => e.reasons.includes('recent')).map((e) => e.id),
    ['5', '6', '7'],
  );
  assert.equal(oldCurrent.targetRecentDistinctBuilds, 3);
  assert.equal(oldCurrent.currentProtectedSeparately, true);
});
test('malformed activation history holds every generated build without authorizing reclamation', () => {
  for (const history of [{}, [null], [{ id: '0' }, { id: 1 }], [{ id: '0' }, { id: '' }], [{ id: '0' }, { id: '  ' }], [{ id: '0' }, {}]]) {
    const plan = planGeneratedRetention({ ...input, history });
    assert.equal(plan.entries.length, builds.length);
    for (const entry of plan.entries) {
      assert.equal(entry.action, 'hold');
      assert.ok(entry.reasons.includes('incomplete-reference-evidence'));
    }
    assert.equal(plan.candidateAllocatedBytes, 0);
    assert.equal(plan.applyAllowed, false);
    assert.equal(plan.bytesReclaimed, 0);
  }
});
