import { engineeringProfile, validEngineeringScope } from './engineering-scope.mjs';
import fs from 'node:fs';
import { isAbsolute } from 'node:path';
import { createHash, createPublicKey, createPrivateKey, X509Certificate } from 'node:crypto';
import { readPrivateJson } from './private-json.mjs';
import { validateAuthorityRequest } from './verified-consume-receipt.mjs';
import { admissionPairScope } from './admission-pair.mjs';
import { canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { openAdmissionHttp } from './admission-http.mjs';
import { admissionDigest } from './task-admission.mjs';
import { pairedBridgeTarget, configuredPairedBridgeProtocols, createPairedBridge } from './paired-bridge-client.mjs';
const exact = (v, k) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === [...k].sort().join(',');
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const freeze = (v) => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) freeze(x);
    Object.freeze(v);
  }
  return v;
};
const fail = () => {
  throw Error('Полный профиль независимых ролей не подтверждён');
};
export const pairedHash = (v) => createHash('sha256').update(canonicalReceiptJson(v)).digest('hex');
export function readPairedTlsFile(file, privateKey = false) {
  if (typeof file !== 'string' || !isAbsolute(file)) fail();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== process.getuid() ||
      st.nlink !== 1 ||
      st.size > 65536 ||
      (privateKey ? (st.mode & 0o7777) !== 0o600 : (st.mode & 0o022) !== 0)
    )
      fail();
    const buf = Buffer.alloc(65537),
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > 65536) fail();
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}
// Только разбор и проверка custody; не открывает БД и не общается с bridge.
export function parsePairedProfile(filename) {
  try {
    if (typeof filename !== 'string' || !isAbsolute(filename)) fail();
    const c = readPrivateJson(filename, { maxBytes: 16384 });
    if (
      !exact(c, ['schema', 'protocol', 'packUid', 'scope', 'policy', 'roles', 'admissionFile', 'bridge']) ||
      c.schema !== 1 ||
      c.protocol !== 'signed-pair-v1' ||
      c.packUid !== process.getuid() ||
      !exact(c.scope, ['taskId', 'stateVersion', 'request']) ||
      ![c.scope.taskId, c.scope.stateVersion].every(pos) ||
      !exact(c.policy, ['commit', 'artifact', 'criterion']) ||
      typeof c.policy.commit !== 'string' ||
      !/^[a-f0-9]{40}$/.test(c.policy.commit) ||
      c.policy.artifact !== null ||
      typeof c.policy.criterion !== 'string' ||
      !c.policy.criterion.trim() ||
      c.policy.criterion.length > 1000
    )
      fail();
    const request = validateAuthorityRequest({ schema: 1, request: c.scope.request });
    if (
      !['bounded-docs-review-v1', engineeringProfile].includes(request.profileId) ||
      (request.profileId === engineeringProfile &&
        (!validEngineeringScope(request.engineeringScope, request, c.scope.taskId) ||
          c.policy.commit !== request.engineeringScope.sourceCommit)) ||
      typeof request.note !== 'string' ||
      !request.note ||
      request.note.trim() !== request.note ||
      request.note.includes('\0') ||
      Buffer.byteLength(request.note) > 1024 ||
      !request.branch.trim()
    )
      fail();
    const roleNames = ['admission', 'controller', 'operator', 'processWitness', 'effectAuthority'];
    if (!exact(c.roles, roleNames)) fail();
    const ids = [],
      uids = [],
      hashes = [],
      publics = [];
    const keys = {};
    for (const name of roleNames) {
      const r = c.roles[name],
        http = ['admission', 'controller', 'operator'].includes(name),
        signing = name !== 'admission';
      if (
        !exact(r, ['id', 'uid', ...(http ? ['tokenSha256'] : []), ...(signing ? ['publicKey'] : [])]) ||
        typeof r.id !== 'string' ||
        !new RegExp(
          '^' +
            (name === 'processWitness' ? 'process-witness' : name === 'effectAuthority' ? 'effect-authority' : name) +
            ':[a-z0-9-]{1,48}$',
        ).test(r.id) ||
        !pos(r.uid) ||
        r.uid === c.packUid ||
        (http && !hex(r.tokenSha256))
      )
        fail();
      ids.push(r.id);
      uids.push(r.uid);
      if (http) hashes.push(r.tokenSha256);
      if (signing) {
        const key = createPublicKey(r.publicKey);
        if (
          typeof r.publicKey !== 'string' ||
          key.asymmetricKeyType !== 'ed25519' ||
          key.export({ type: 'spki', format: 'pem' }) !== r.publicKey
        )
          fail();
        keys[name] = key;
        publics.push(r.publicKey);
      }
    }
    if (
      new Set(ids).size !== 5 ||
      new Set(uids).size !== 5 ||
      new Set(hashes).size !== 3 ||
      new Set(publics).size !== 4
    )
      fail();
    const b = c.bridge;
    if (
      !exact(b, [
        'origin',
        'serverSpkiSha256',
        'caFile',
        'clientCertFile',
        'clientKeyFile',
        'authorityId',
        'admissionId',
        'rootScopeHash',
        'boot',
        'runnerUid',
      ]) ||
      typeof b.origin !== 'string' ||
      !hex(b.serverSpkiSha256) ||
      !hex(b.rootScopeHash) ||
      !uuid(b.boot) ||
      typeof b.authorityId !== 'string' ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(b.authorityId) ||
      typeof b.admissionId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(b.admissionId) ||
      !pos(b.runnerUid) ||
      uids.includes(b.runnerUid) ||
      b.runnerUid === c.packUid
    )
      fail();
    const url = new URL(b.origin);
    if (url.protocol !== 'https:' || url.origin !== b.origin || url.username || url.password) fail();
    const cert = new X509Certificate(readPairedTlsFile(b.clientCertFile)),
      clientKey = createPrivateKey(readPairedTlsFile(b.clientKeyFile, true));
    readPairedTlsFile(b.caFile);
    const clientDer = createPublicKey(clientKey).export({ type: 'spki', format: 'der' });
    if (
      !cert.publicKey.export({ type: 'spki', format: 'der' }).equals(clientDer) ||
      Object.values(keys).some((k) => k.export({ type: 'spki', format: 'der' }).equals(clientDer))
    )
      fail();
    if (typeof c.admissionFile !== 'string' || !isAbsolute(c.admissionFile)) fail();
    const admission = openAdmissionHttp(c.admissionFile, c.roles.admission.id, {
      invocation: true,
      engineering: request.profileId === engineeringProfile,
    });
    if (admission.tokenSha256 !== c.roles.admission.tokenSha256) fail();
    admission.checkBody({ project: request.project });
    const policy = {
      operatorId: c.roles.operator.id,
      principal: c.roles.controller.id,
      branch: request.branch,
      criterion: c.policy.criterion,
      devId: c.scope.taskId,
      project: request.project,
      queueId: request.queueId,
      generation: request.generation,
      attempt: request.attempt,
      baseRev: request.expectedRev,
      invocation: request.invocation,
      commit: c.policy.commit,
      operatorKey: keys.operator,
      ...(request.profileId === engineeringProfile && {
        engineeringScope: request.engineeringScope,
        executorId: request.executorId,
      }),
    };
    const evidenceKeys = { controller: keys.controller, witness: keys.effectAuthority };
    const pairScope = admissionPairScope(c.roles.admission.id, policy, evidenceKeys, keys.processWitness);
    freeze(c);
    Object.freeze(policy);
    Object.freeze(evidenceKeys);
    Object.freeze(admission);
    return {
      filename,
      configurationSha256: pairedHash(c),
      raw: c,
      request,
      policy,
      evidenceKeys,
      observerKey: keys.processWitness,
      pairScope,
      pairOwner: 'pair:' + createHash('sha256').update(JSON.stringify(pairScope)).digest('hex'),
      profileSha256: pairedHash({
        protocol: c.protocol,
        packUid: c.packUid,
        scope: c.scope,
        policy: c.policy,
        roles: c.roles,
      }),
      rolePinsSha256: pairedHash(c.roles),
      admission,
    };
  } catch {
    fail();
  }
}
export function loadPairedProfile(env) {
  if (env.TASK_PAIRED_PROFILE_FILE === undefined) return null;
  const c = parsePairedProfile(env.TASK_PAIRED_PROFILE_FILE);
  if (
    env.DEV_RECONCILIATION_SCOPE_FILE !== undefined ||
    env.OCW_PROXY_BASE ||
    (env.PACK_OCW_LEGACY_MODE !== undefined && env.PACK_OCW_LEGACY_MODE !== 'closed') ||
    env.PACK_OCW_ROLLBACK_KEY_ID !== undefined ||
    (env.TASK_ADMISSION_KEY_ID !== undefined && env.TASK_ADMISSION_KEY_ID !== c.raw.roles.admission.id) ||
    (env.TASK_ADMISSION_HTTP_FILE !== undefined && env.TASK_ADMISSION_HTTP_FILE !== c.raw.admissionFile)
  )
    fail();
  return pairedRuntime(c);
}
// Existing static mode always handshakes. A persisted dynamic registration can
// re-open for historical/recovery reads without requiring a healthy bridge;
// every actual start/consume still runs the independent phase proof.
export function pairedRuntime(c, { handshake = true } = {}) {
  const bridge = Object.freeze(createPairedBridge(c));
  if (handshake) bridge.handshake();
  const authorize = (who) => who?.via === 'key' && who.role === 'worker' && who.id === c.raw.roles.controller.id;
  return Object.freeze({
    ...c,
    bridge,
    options: Object.freeze({
      ordinaryLaunchControl: true,
      ordinaryEvidenceKeys: c.evidenceKeys,
      ordinaryCheckPolicy: c.policy,
      ...(c.request.profileId === engineeringProfile && {
        ordinaryNoStartRequest: {
          taskId: c.raw.scope.taskId,
          request: c.request,
          stateVersion: c.raw.scope.stateVersion,
        },
      }),
      attestAdmissionPair: Object.freeze({ key: c.observerKey, read: bridge.attest }),
      verifyAdmissionExclusion: bridge.exclude,
      authorizeReconciliationController: authorize,
      authorizeReconciliationControl: authorize,
    }),
  });
}

// Устанавливается владельцем на узле исполнения. Приватные ключи и bearer в экспорт не входят.
export function pairedExecutionPins(filename) {
  const c = parsePairedProfile(filename);
  const { bridge, roles, scope } = c.raw;
  const cert = new X509Certificate(readPairedTlsFile(bridge.clientCertFile));
  return {
    target: pairedBridgeTarget(c),
    protocols: configuredPairedBridgeProtocols(c),
    request: scope.request,
    stateVersion: scope.stateVersion,
    roles: Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, role.uid])),
    pairScope: c.pairScope,
    digest: admissionDigest(scope.taskId, c.request, { exclusive: true, pairOwner: c.pairOwner }),
    clientPin: createHash('sha256')
      .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
    serverPin: bridge.serverSpkiSha256,
  };
}

// Два профиля используют одну каноническую базу. На каждую карточку одна неизменяемая пара.
export function checkPairedPool(a, b) {
  if (
    !a ||
    !b ||
    a.rolePinsSha256 !== b.rolePinsSha256 ||
    (a.request.profileId === engineeringProfile && b.request.profileId === engineeringProfile
      ? a.raw.admissionFile === b.raw.admissionFile
      : a.raw.admissionFile !== b.raw.admissionFile) ||
    a.raw.packUid !== b.raw.packUid ||
    a.raw.bridge.boot !== b.raw.bridge.boot ||
    a.raw.bridge.origin === b.raw.bridge.origin ||
    (a.request.profileId === engineeringProfile && b.request.profileId === engineeringProfile
      ? a.request.project === b.request.project
      : a.request.project !== b.request.project) ||
    (a.request.profileId === engineeringProfile) !== (b.request.profileId === engineeringProfile) ||
    (a.request.profileId === engineeringProfile &&
      (a.request.engineeringScope.repository.toLowerCase() === b.request.engineeringScope.repository.toLowerCase() ||
        a.request.engineeringScope.scopeSha256 === b.request.engineeringScope.scopeSha256)) ||
    a.raw.scope.taskId === b.raw.scope.taskId ||
    ['claimIdentity', 'invocation', 'queueId', 'executorId'].some((k) => a.request[k] === b.request[k]) ||
    ['runnerUid', 'admissionId', 'rootScopeHash'].some((k) => a.raw.bridge[k] === b.raw.bridge[k])
  )
    fail();
  return b;
}

export function loadPairedPeer(env, first) {
  if (env.TASK_PAIRED_PEER_FILE === undefined) return null;
  if (!first) fail();
  return checkPairedPool(first, loadPairedProfile({ ...env, TASK_PAIRED_PROFILE_FILE: env.TASK_PAIRED_PEER_FILE }));
}
