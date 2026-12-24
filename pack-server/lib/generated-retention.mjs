import { createHash } from 'node:crypto';

// Чистая политика: разрешение на изменение выдаёт storage controller под общим барьером.
export function planGeneratedRetention({
  builds,
  current,
  history,
  pinned = [],
  inputs = [],
  referencesComplete = false,
}) {
  const reasons = new Map();
  const protect = (id, reason) => {
    if (!id) return;
    reasons.set(id, [...(reasons.get(id) ?? []), reason]);
  };
  const validHistory =
    Array.isArray(history) &&
    history.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof entry.id === 'string' &&
        entry.id.trim().length > 0,
    );
  protect(current, 'current');
  if (validHistory) {
    protect(history.findLast((entry) => entry.id !== current)?.id, 'activation-rollback');
  }
  pinned.forEach((id) => protect(id, 'pinned'));
  inputs.forEach((id) => protect(id, 'active-or-queued-input'));
  const ids = new Set();
  for (const build of builds) {
    if (ids.has(build.id)) throw new Error('Повторяющийся ID сборки');
    ids.add(build.id);
  }
  const completed = builds.filter((b) => b.verifiedTerminal === true && Number.isFinite(Date.parse(b.completedAt)));
  // Три последних завершённых distinct ID защищены дополнительно к current.
  const recent = new Set();
  for (const b of [...completed].sort(
    (a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt) || a.id.localeCompare(b.id),
  )) {
    if (recent.size >= 3) break;
    recent.add(b.id);
  }
  recent.forEach((id) => protect(id, 'recent'));
  const globalHold =
    !referencesComplete || !current || !validHistory || !history.some((e) => e.id !== current);
  const entries = builds
    .map((b) => {
      const holds = [...(reasons.get(b.id) ?? [])];
      if (globalHold) holds.push('incomplete-reference-evidence');
      if (!completed.includes(b)) holds.push('unknown-terminal-result');
      if (b.verifiedManifest !== true || b.exclusiveOwnership !== true) holds.push('unverified-ownership-or-manifest');
      if (!Number.isSafeInteger(b.allocatedBytes) || b.allocatedBytes < 0) holds.push('unknown-allocated-bytes');
      return {
        id: b.id,
        manifestSha256: b.manifestSha256 ?? null,
        allocatedBytes: b.allocatedBytes ?? null,
        action: holds.length ? 'hold' : 'candidate',
        reasons: holds,
        historicalApiImpact: 'В карантине generated GET вернёт 404 до restore; purge необратим; source GET сохраняется',
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const plan = {
    version: 1,
    mode: 'dry-run',
    applyAllowed: false,
    blockedBy: 'Чистый план не разрешает изменение хранилища',
    targetRecentDistinctBuilds: 3,
    currentProtectedSeparately: true,
    entries,
    candidateAllocatedBytes: entries.filter((e) => e.action === 'candidate').reduce((n, e) => n + e.allocatedBytes, 0),
    bytesReclaimed: 0,
  };
  return {
    ...plan,
    sha256: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
  };
}
