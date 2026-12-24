import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const engineeringProfile = 'bounded-engineering-v1';
export const engineeringCheck = 'ordinary-engineering-check-v1';
export const engineeringCheckWindowMs = 90000;
export const ENGINEERING_FILE_BYTES = 64 * 1024;
export const ENGINEERING_TOTAL_BYTES = 192 * 1024;
export const ENGINEERING_DOCUMENT_BYTES = 512 * 1024;
export const ENGINEERING_EVIDENCE_PAYLOAD_BYTES = 1280 * 1024;
export const ENGINEERING_EVIDENCE_BYTES = 2 * 1024 * 1024;
export const evidencePayloadLimit = (scope, role) =>
  scope && role === 'witness' ? ENGINEERING_EVIDENCE_PAYLOAD_BYTES : 16384;
export const pairedBodyLimit = (profile, action) =>
  profile?.request.profileId === engineeringProfile &&
  ['reconciliation-evidence', 'reconciliation-stop-evidence'].includes(action)
    ? ENGINEERING_EVIDENCE_BYTES
    : 16384;
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && isDeepStrictEqual(Object.keys(v).sort(), [...keys].sort());
const sha1 = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const sha256 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const project = (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(v);
const repo = (v) =>
  typeof v === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v) &&
  !v.includes('..') &&
  !v.endsWith('.git');
export const sybilModel = 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1214';
export const sybilModel1017 = 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017';
const sybilModels = [sybilModel, sybilModel1017];
export const sybilFreeDeadline = Date.parse('2026-12-31T10:00:00Z');
export function validSybilRoute(route) {
  return Boolean(
    exact(route, ['provider', 'model', 'transport', 'freeUntil']) &&
    route.provider === 'sybil' &&
    sybilModels.includes(route.model) &&
    route.transport === 'opencode' &&
    Number.isSafeInteger(route.freeUntil) &&
    route.freeUntil > 0 &&
    route.freeUntil <= sybilFreeDeadline,
  );
}
export function sybilRouteOpen(scope, now = Date.now()) {
  return !scope?.providerRoute || (validSybilRoute(scope.providerRoute) && now < scope.providerRoute.freeUntil);
}
export function validEngineeringScope(scope, request, id) {
  return Boolean(
    (exact(scope, ['sourceCommit', 'repository', 'destinationRef', 'scopeSha256']) ||
      (exact(scope, ['sourceCommit', 'repository', 'destinationRef', 'scopeSha256', 'providerRoute']) &&
        request.executorId === 'freellmapi' &&
        validSybilRoute(scope.providerRoute))) &&
    sha1(scope.sourceCommit) &&
    repo(scope.repository) &&
    sha256(scope.scopeSha256) &&
    project(request.project) &&
    Number.isSafeInteger(id) &&
    id > 0 &&
    Number.isSafeInteger(request.generation) &&
    request.generation > 0 &&
    Number.isSafeInteger(request.attempt) &&
    request.attempt > 0 &&
    typeof request.invocation === 'string' &&
    /^[a-f0-9-]{36}$/.test(request.invocation) &&
    request.branch ===
      `ocw/${request.project}/${id}-${request.generation}-${request.attempt}-${request.invocation.slice(0, 12)}` &&
    scope.destinationRef === 'refs/heads/' + request.branch,
  );
}
export function validEngineeringEffect(effect, scope, digest) {
  return Boolean(
    exact(effect, [
      'kind',
      'repository',
      'destinationRef',
      'sourceCommit',
      'resultCommit',
      'artifactSha256',
      'scopeSha256',
    ]) &&
    effect.kind === 'git-branch-created-v1' &&
    effect.repository === scope.repository &&
    effect.destinationRef === scope.destinationRef &&
    effect.sourceCommit === scope.sourceCommit &&
    effect.scopeSha256 === scope.scopeSha256 &&
    sha1(effect.resultCommit) &&
    effect.resultCommit !== scope.sourceCommit &&
    sha256(digest) &&
    effect.artifactSha256 === digest,
  );
}
export function engineeringArtifactDigest(artifact, scope, { allowEmpty = false } = {}) {
  if (
    !exact(artifact, ['sourceCommit', 'changes']) ||
    artifact.sourceCommit !== scope.sourceCommit ||
    !Array.isArray(artifact.changes) ||
    (!allowEmpty && artifact.changes.length < 1) ||
    artifact.changes.length > 6
  )
    return null;
  const paths = new Set();
  let total = 0;
  for (const change of artifact.changes) {
    if (
      !exact(change, ['file', 'before', 'after', 'content']) ||
      typeof change.file !== 'string' ||
      !/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.mjs$/.test(change.file) ||
      change.file.includes('..') ||
      paths.has(change.file) ||
      !sha256(change.before) ||
      !sha256(change.after) ||
      change.before === change.after ||
      typeof change.content !== 'string' ||
      Buffer.byteLength(change.content) > ENGINEERING_FILE_BYTES ||
      (total += Buffer.byteLength(change.content)) > ENGINEERING_TOTAL_BYTES ||
      createHash('sha256').update(change.content).digest('hex') !== change.after
    )
      return null;
    paths.add(change.file);
  }
  const serialized = JSON.stringify(artifact);
  return Buffer.byteLength(serialized) <= ENGINEERING_DOCUMENT_BYTES
    ? createHash('sha256').update(serialized).digest('hex')
    : null;
}
export function validEngineeringTerminal(record, scope) {
  if (record.outcome !== 'success')
    return (
      record.noIrreversibleEffect === true &&
      record.effect === undefined &&
      engineeringArtifactDigest(record.artifact, scope, { allowEmpty: true }) !== null
    );
  const digest = engineeringArtifactDigest(record.artifact, scope);
  return (
    record.noIrreversibleEffect === false &&
    validEngineeringEffect(record.effect, scope, digest) &&
    isDeepStrictEqual(record.acceptedCheck?.effect, record.effect) &&
    isDeepStrictEqual(record.acceptedCheck?.engineeringScope, scope)
  );
}
