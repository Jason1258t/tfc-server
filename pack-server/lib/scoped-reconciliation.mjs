import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError } from './util.mjs';

export const SCOPED_HEADER = 'x-tfc-reconciliation-authorization';
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hex = /^[a-f0-9]{64}$/;
const slug = /^[a-z][a-z0-9-]{0,47}$/;
const token = /^Bearer (tfcr_[A-Za-z0-9_-]{43})$/;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const exact = (object, fields) =>
  object && typeof object === 'object' && Object.keys(object).sort().join(',') === fields.split(',').sort().join(',');
const fail = (status) => {
  throw new HttpError(status, 'Служебная сверка попытки недоступна');
};

function load(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.size > 8192)
      throw new Error('Unsafe scoped reconciliation config');
    const buf = Buffer.alloc(8193);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes > 8192) throw new Error('Unsafe scoped reconciliation config');
    return JSON.parse(buf.toString('utf8', 0, bytes));
  } finally {
    fs.closeSync(fd);
  }
}

export function openScopedReconciliation(filename, directory) {
  if (!filename) return null;
  const c = load(filename);
  if (
    !exact(c, 'scope,controllerSha256,verifierSha256,ordinaryPublisherId,ordinaryPublisherName,expiresAt') ||
    !exact(c.scope, 'devId,project,queueId,generation,attempt,claimIdentity,baseRev,executorId,profileId') ||
    ![c.scope.devId, c.scope.generation, c.scope.attempt, c.scope.baseRev, c.expiresAt].every(positive) ||
    c.expiresAt > Date.now() + 30 * 60_000 ||
    ![c.scope.project, c.scope.profileId].every((v) => typeof v === 'string' && slug.test(v)) ||
    ![c.scope.queueId, c.scope.claimIdentity].every((v) => typeof v === 'string' && id.test(v)) ||
    !['main', 'freellmapi'].includes(c.scope.executorId) ||
    ![c.controllerSha256, c.verifierSha256].every((v) => typeof v === 'string' && hex.test(v)) ||
    c.controllerSha256 === c.verifierSha256 ||
    ![c.ordinaryPublisherId, c.ordinaryPublisherName].every(
      (v) => typeof v === 'string' && v.length > 0 && v.length <= 160,
    )
  )
    throw new Error('Invalid scoped reconciliation config');

  fs.mkdirSync(directory, { recursive: true });
  const ledger = join(directory, 'scoped-reconciliation.db');
  const fd = fs.openSync(
    ledger,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1)
      throw new Error('Unsafe scoped reconciliation ledger');
  } finally {
    fs.closeSync(fd);
  }
  const db = new DatabaseSync(ledger);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 1000;
    CREATE TABLE IF NOT EXISTS release_proof (
      claim TEXT PRIMARY KEY, exact_binding TEXT NOT NULL
    )`);
  const put = db.prepare('INSERT OR IGNORE INTO release_proof VALUES (?, ?)');
  const read = db.prepare('SELECT exact_binding FROM release_proof WHERE claim = ?');
  const scope = Object.freeze(c.scope);
  const principal = Object.freeze({
    id: 'terminal-canary:' + scope.claimIdentity,
    name: 'OCW terminal canary',
    role: 'worker',
    via: 'key',
  });
  const live = (now = Date.now()) => c.expiresAt > now;
  const authorize = (who) => who === principal && live();
  const matches = (idValue, b) =>
    idValue === scope.devId &&
    b?.claimIdentity === scope.claimIdentity &&
    b.queueId === scope.queueId &&
    b.generation === scope.generation &&
    b.attempt === scope.attempt &&
    b.baseRev === scope.baseRev + 1;
  const proofBytes = (b) =>
    JSON.stringify([
      scope.devId,
      scope.project,
      scope.queueId,
      scope.generation,
      scope.attempt,
      scope.claimIdentity,
      scope.baseRev,
      scope.executorId,
      scope.profileId,
      b.completionId,
      b.fence,
    ]);
  const ordinaryPrincipal = Object.freeze({
    id: c.ordinaryPublisherId,
    name: c.ordinaryPublisherName,
  });

  const ordinaryPublisher = (who) =>
    who?.via === 'key' &&
    ['admin', 'worker'].includes(who.role) &&
    who.id === ordinaryPrincipal.id &&
    who.name === ordinaryPrincipal.name;

  function snapshot(who, now, mode, readOrdinary, after) {
    if (!authorize(who)) return null;
    const source = readOrdinary(ordinaryPrincipal, now);
    const lanes = source?.currentByExecutor;
    if (
      !lanes ||
      !Object.hasOwn(lanes, 'main') ||
      !Object.hasOwn(lanes, 'freellmapi') ||
      !Array.isArray(source.waiting) ||
      [
        source.current,
        ...Object.values(lanes),
        ...Object.values(source.activeByProvider ?? {}),
        ...source.waiting,
      ].some((entry) => entry?.devId === scope.devId || entry?.queueId === scope.queueId)
    )
      return null;
    if (mode === 'terminal' && (!positive(after) || source.publishedAt <= after || !read.get(scope.claimIdentity)))
      return null;
    const currentByExecutor = { main: null, freellmapi: null };
    if (mode === 'start')
      currentByExecutor[scope.executorId] = {
        devId: scope.devId,
        queueId: scope.queueId,
        queueGeneration: scope.generation,
        project: scope.project,
        trackerRev: scope.baseRev,
        executorId: scope.executorId,
        executionProfileId: scope.profileId,
      };
    return {
      currentByExecutor,
      current: null,
      waiting: [],
      publishedBy: principal.name,
      publishedAt: now,
    };
  }

  function authorizeRequest(req) {
    if (!live()) fail(404);
    const raw = req.headersDistinct ?? {};
    if (Object.hasOwn(req.headers, 'authorization') || (raw[SCOPED_HEADER]?.length ?? 0) !== 1) fail(403);
    const m = token.exec(req.headers[SCOPED_HEADER]);
    if (!m) fail(401);
    const supplied = createHash('sha256').update(m[1]).digest();
    const isController = timingSafeEqual(supplied, Buffer.from(c.controllerSha256, 'hex'));
    const isVerifier = timingSafeEqual(supplied, Buffer.from(c.verifierSha256, 'hex'));
    if (!isController && !isVerifier) fail(401);
    if (!req.url?.startsWith('/dev/') || /[#%]/.test(req.url)) fail(404);
    const [path, query] = req.url.split('?');
    if (req.url.split('?').length > 2) fail(404);
    const params = new URLSearchParams(query);
    if (isController && req.method === 'GET' && path === '/dev/worker/reconciliation-capability' && !query)
      return {
        parts: ['worker', 'reconciliation-capability'],
        params,
        principal,
      };
    const prefix = '/dev/tasks/' + scope.devId + '/';
    if (!path.startsWith(prefix)) fail(404);
    const action = path.slice(prefix.length);
    if (isVerifier && req.method === 'POST' && action === 'reconciliation-release-proof' && !query)
      return { proof: true };
    if (!isController) fail(403);
    const method = req.method;
    const claimQuery =
      method === 'GET' &&
      ['start-receipt', 'reconciliation-fence', 'reconciliation-control'].includes(action) &&
      query === 'claimIdentity=' + scope.claimIdentity;
    const completionQuery =
      method === 'GET' &&
      action === 'reconcile-receipt' &&
      query === 'completionId=' + params.get('completionId') &&
      id.test(params.get('completionId') ?? '');
    const post =
      method === 'POST' &&
      !query &&
      ['reconcile-start-ordered', 'reconciliation-arm', 'reconciliation-revoke', 'reconcile-attempt-ordered'].includes(
        action,
      );
    if (!claimQuery && !completionQuery && !post) fail(404);
    return {
      parts: ['tasks', String(scope.devId), action],
      params,
      principal,
      post,
    };
  }

  function checkBody(action, b) {
    if (action === 'reconcile-start-ordered') {
      if (
        !b ||
        b.baseRev !== scope.baseRev ||
        b.profileId !== scope.profileId ||
        b.executorId !== scope.executorId ||
        b.queueClaim?.id !== scope.queueId ||
        b.queueClaim?.claimIdentity !== scope.claimIdentity ||
        b.queueClaim?.generation !== scope.generation ||
        b.queueClaim?.attempt !== scope.attempt
      )
        fail(409);
    } else if (!matches(scope.devId, b)) fail(409);
  }

  function validateProof(b) {
    if (!live()) fail(404);
    if (
      !exact(b, 'devId,claimIdentity,queueId,generation,attempt,baseRev,completionId,fence,kind') ||
      !matches(b.devId, b) ||
      !id.test(b.completionId ?? '') ||
      !hex.test(b.fence ?? '') ||
      b.kind !== 'definitive-failure-confirmed-no-effect'
    )
      fail(409);
  }

  function proofReplay(b) {
    validateProof(b);
    const prior = read.get(scope.claimIdentity);
    if (prior && prior.exact_binding !== proofBytes(b)) fail(409);
    return !!prior;
  }

  function putProof(b) {
    validateProof(b);
    const binding = proofBytes(b);
    const created = put.run(scope.claimIdentity, binding).changes === 1;
    if (read.get(scope.claimIdentity)?.exact_binding !== binding) fail(409);
    return created;
  }

  return {
    scope,
    authorize,
    snapshot,
    authorizeRequest,
    checkBody,
    proofReplay,
    putProof,
    principal,
    ordinaryPublisher,
    reserved: (devId) => scope.devId === devId,
    verifyAuthority: ({ principal: actor, start, completionId, fence, reportId }) => {
      if (
        !live() ||
        actor !== principal.id ||
        start.project !== scope.project ||
        reportId !== null ||
        !matches(start.devId, { ...start, baseRev: start.committedRev }) ||
        read.get(scope.claimIdentity)?.exact_binding !== proofBytes({ completionId, fence })
      )
        return null;
      return {
        kind: 'releasable',
        safeTerminal: true,
        noCompetingClaim: true,
        safeToReturn: true,
      };
    },
  };
}
