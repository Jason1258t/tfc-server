import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { admissionDigest } from './task-admission.mjs';
const protocol = 'ocw-paired-authority/v1';
const exact = (v, k) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === [...k].sort().join(',');
const fail = () => {
  throw Error('Независимый bridge удерживает профиль');
};
export const pairedBridgeProtocols = Object.freeze({
  rootLane: 'persistent-lane/v1',
  release: 'canonical-closure-only/v1',
  attestation: 'signed-pair-v1',
  effect: 'independent-effect/v1',
  operator: 'independent-operator/v1',
  custody: 'five-role-uid/v1',
});
export const configuredPairedBridgeProtocols = (c) =>
  c.request.profileId === 'bounded-engineering-v1'
    ? { ...pairedBridgeProtocols, engineeringEffect: 'git-branch-created-v1' }
    : pairedBridgeProtocols;
export function pairedBridgeTarget(c) {
  const b = c.raw.bridge;
  return {
    authorityId: b.authorityId,
    admissionId: b.admissionId,
    rootScopeHash: b.rootScopeHash,
    boot: b.boot,
    profileSha256: c.profileSha256,
    rolePinsSha256: c.rolePinsSha256,
  };
}
function hold(c, v, phase) {
  if (!exact(v, ['grant', 'lane', 'profile', 'state', 'mode', 'cancellation', 'retention', 'validUntil'])) fail();
  const b = c.raw.bridge,
    r = c.request;
  if (
    !isDeepStrictEqual(v.grant, {
      scopeHash: b.rootScopeHash,
      owner: b.admissionId,
      claim: r.claimIdentity,
      invocation: r.invocation,
      runnerUid: b.runnerUid,
      boot: b.boot,
    }) ||
    !isDeepStrictEqual(v.lane, { owner: b.admissionId, runnerUid: b.runnerUid }) ||
    !isDeepStrictEqual(v.profile, { scopeHash: b.rootScopeHash, owner: b.admissionId }) ||
    v.retention !== 'canonical-closure-only/v1' ||
    !Number.isSafeInteger(v.validUntil) ||
    v.validUntil <= Date.now() ||
    v.validUntil > Date.now() + 5000
  )
    fail();
  if (phase === 'terminal') {
    if (
      !['reserved', 'drained-held'].includes(v.state) ||
      !['normal', 'hold'].includes(v.mode) ||
      !['none', 'marked'].includes(v.cancellation) ||
      (v.state === 'reserved' && v.cancellation !== 'marked')
    )
      fail();
  } else if (v.state !== 'reserved' || v.mode !== 'normal' || v.cancellation !== 'none') fail();
  return v.validUntil;
}
function binding(c, b, phase) {
  const r = c.request,
    start = b?.start;
  if (
    !start ||
    start.devId !== c.raw.scope.taskId ||
    start.project !== r.project ||
    start.queueId !== r.queueId ||
    start.generation !== r.generation ||
    start.attempt !== r.attempt ||
    start.claimIdentity !== r.claimIdentity ||
    start.committedRev !== r.expectedRev + 1 ||
    b.principal !== c.raw.roles.controller.id ||
    b.admissionDigest !== admissionDigest(c.raw.scope.taskId, r, { exclusive: true, pairOwner: c.pairOwner }) ||
    b.stateVersion !== c.raw.scope.stateVersion
  )
    fail();
  if (phase === 'terminal') {
    if (
      b.phase !== undefined ||
      b.invocation !== undefined ||
      typeof b.completionId !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(b.completionId) ||
      typeof b.fence !== 'string' ||
      !/^[a-f0-9]{64}$/.test(b.fence)
    )
      fail();
  } else if (!['start', 'consume'].includes(phase) || b.phase !== phase || b.invocation !== r.invocation) fail();
}
export function createPairedBridge(c) {
  const target = pairedBridgeTarget(c);
  const exchange = (operation, data, terminal = false) => {
    const request = { protocol, operation, nonce: randomUUID(), target, data };
    const input = JSON.stringify(request);
    if (Buffer.byteLength(input) > 16384) fail();
    const child = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./paired-bridge-cli.mjs', import.meta.url)),
        c.filename,
        operation,
        c.configurationSha256,
      ],
      {
        input,
        encoding: 'utf8',
        timeout: terminal ? 6000 : 3500,
        maxBuffer: 32768,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        windowsHide: true,
      },
    );
    if (terminal && (child.status === 2 || child.error?.code === 'ETIMEDOUT')) throw new HttpError(503,'Engineering terminal bridge transport unknown');
    if (child.error || child.status !== 0) fail();
    let response;
    try {
      response = JSON.parse(child.stdout);
    } catch {
      fail();
    }
    if (
      !exact(response, ['protocol', 'operation', 'nonce', 'target', 'body']) ||
      response.protocol !== protocol ||
      response.operation !== operation ||
      response.nonce !== request.nonce ||
      !isDeepStrictEqual(response.target, target)
    )
      fail();
    return response.body;
  };
  return {
    handshake() {
      const body = exchange('handshake', {});
      if (
        !exact(body, ['protocols', 'rolePinsSha256']) ||
        !isDeepStrictEqual(body.protocols, configuredPairedBridgeProtocols(c)) ||
        body.rolePinsSha256 !== c.rolePinsSha256
      )
        fail();
    },
    attest(message) {
      if (typeof message !== 'string' || Buffer.byteLength(message) > 12288) fail();
      let parts;
      try {
        parts = JSON.parse(message);
      } catch {
        fail();
      }
      if (
        !Array.isArray(parts) ||
        parts.length !== 6 ||
        parts[0] !== 'ocw-admission-pair-v1' ||
        !isDeepStrictEqual(parts[1], c.pairScope) ||
        !['start', 'consume', 'terminal'].includes(parts[2]) ||
        !Number.isSafeInteger(parts[4]) ||
        parts[4] > Date.now() ||
        parts[4] < Date.now() - (parts[2]==='terminal' && c.request.profileId==='bounded-engineering-v1' ? 10000 : 5000)
      )
        fail();
      binding(c, parts[3], parts[2]);
      const body = exchange('attest', { message }, parts[2] === 'terminal' && c.request.profileId==='bounded-engineering-v1');
      if (!exact(body, ['controllerSignature', 'observerSignature', 'rootHold'])) fail();
      hold(c, body.rootHold, parts[2]);
      const signatures = {};
      for (const [name, key] of [
        ['controller', c.evidenceKeys.controller],
        ['observer', c.observerKey],
      ]) {
        const encoded = body[name + 'Signature'];
        if (typeof encoded !== 'string' || encoded.length !== 88) fail();
        const bytes = Buffer.from(encoded, 'base64');
        if (
          bytes.toString('base64') !== encoded ||
          bytes.length !== 64 ||
          !verify(null, Buffer.from(message), key, bytes)
        )
          fail();
        signatures[name] = bytes;
      }
      return { controller: signatures.controller, witness: signatures.observer };
    },
    exclude(value) {
      if (!Object.isFrozen(value) || !Object.isFrozen(value.start)) fail();
      const phase = value.phase ?? 'terminal';
      binding(c, value, phase);
      const body = exchange('exclude', { binding: value }, phase === 'terminal' && c.request.profileId==='bounded-engineering-v1');
      if (!exact(body, ['rootHold'])) fail();
      const validUntil = hold(c, body.rootHold, phase);
      return phase === 'terminal' ? true : { binding: value, exclusive: true, validUntil };
    },
  };
}
