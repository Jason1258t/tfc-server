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
    ['4', '5'],
  );
  assert.equal(p.candidateAllocatedBytes, 1024);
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
