import test from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { bootTaskAuthorityFixture } from './authority-http-fixture.mjs';
import {
  authorityReadCapability,
  openTaskAuthority,
  TASK_AUTHORITY_HEADER,
} from '../ocw-server/lib/task-authority.mjs';
import { admissionDigest } from '../pack-server/lib/task-admission.mjs';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';
import { canonicalReceiptJson } from '../pack-server/lib/authority-consume-receipt.mjs';
import { generateKeyPairSync } from 'node:crypto';

test('Приватная конфигурация и неверный канонический ответ не раскрывают содержимое', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'authority-malformed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = 'ocwu_' + randomBytes(32).toString('base64url'),
    file = join(dir, 'private.json');
  writeFileSync(file, token, { mode: 0o600 });
  assert.throws(
    () => openTaskAuthority(file),
    (e) => !e.message.includes(token) && !e.message.includes('ocwu_'),
  );
  const upstream = 'tfcu_' + randomBytes(32).toString('base64url'),
    upstreamFile = join(dir, 'upstream');
  writeFileSync(upstreamFile, upstream, { mode: 0o600 });
  const request = {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'pack',
    expectedRev: 1,
    claimIdentity: randomUUID(),
    executorId: 'freellmapi',
    profileId: 'ordinary-local-code-v1',
    branch: 'feat/fixture',
    invocation: randomUUID(),
  };
  const der = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' });
  const hash = (x) => createHash('sha256').update(x).digest('hex');
  const base = {
    schema: 1,
    kind: 'consumed',
    taskId: 1,
    verifiedRequest: request,
    stateVersion: 1,
    controllerSpkiDerBase64: der.toString('base64'),
    controllerSpkiSha256: hash(der),
    canonicalProofSha256: 'a'.repeat(64),
    canonicalReceiptSha256: 'b'.repeat(64),
  };
  let response = base;
  t.mock.method(globalThis, 'fetch', async () => {
    const wire = JSON.parse(JSON.stringify(response));
    return new Response(
      JSON.stringify({
        ...wire,
        [wire.kind === 'consumed' ? 'verifiedReceiptSha256' : 'closureReceiptSha256']: hash(canonicalReceiptJson(wire)),
      }),
    );
  });
  const store = openTaskStoreTfc({
    packBase: 'http://127.0.0.1:1',
    packToken: 'fixture-ordinary',
    authorityTokenFile: upstreamFile,
  });
  assert.equal((await store.readAuthority('tfc:pack/pack:1', 'consumed', request)).taskRef, 'tfc:pack/pack:1');
  assert.deepEqual(authorityReadCapability(store).kinds, [
    'consumed',
    'stopped',
    'terminal',
    'unused',
    'never-admitted',
  ]);
  for (const malformed of [
    { ...base, unexpected: true },
    { ...base, taskId: 2 },
    {
      ...base,
      controllerSpkiDerBase64: Buffer.from('invalid DER').toString('base64'),
      controllerSpkiSha256: hash('invalid DER'),
    },
  ]) {
    response = malformed;
    await assert.rejects(
      store.readAuthority('tfc:pack/pack:1', 'consumed', request),
      (e) => e.status === 409 && !e.message.includes('invalid DER') && !e.message.includes(upstream),
    );
  }
  const completionId = randomUUID();
  const closure = {
    schema: 1,
    kind: 'stopped',
    taskId: 1,
    startReceipt: {
      schema: 1,
      state: 'current',
      holder: 'ocworker',
      devId: 1,
      claimIdentity: request.claimIdentity,
      project: request.project,
      queueId: request.queueId,
      generation: request.generation,
      attempt: request.attempt,
      committedRev: request.expectedRev + 1,
    },
    verifiedRequest: request,
    stateVersion: 1,
    completionId,
    controllerSpkiDerBase64: base.controllerSpkiDerBase64,
    controllerSpkiSha256: base.controllerSpkiSha256,
    closureProofSha256: 'c'.repeat(64),
    terminalReceipt: null,
  };
  response = closure;
  assert.equal(
    (await store.readAuthority('tfc:pack/pack:1', 'stopped', request, completionId)).completionId,
    completionId,
  );
  for (const malformed of [
    { ...closure, completionId: randomUUID() },
    { ...closure, taskId: 2 },
    { ...closure, extra: true },
    { ...closure, startReceipt: { ...closure.startReceipt, claimIdentity: randomUUID() } },
    ...[
      { schema: 2 },
      { state: 'started' },
      { holder: 'other' },
      { extra: true },
      { generation: 1.5 },
      { committedRev: Number.MAX_SAFE_INTEGER + 1 },
      { holder: undefined },
    ].map((patch) => ({ ...closure, startReceipt: { ...closure.startReceipt, ...patch } })),
  ]) {
    response = malformed;
    await assert.rejects(store.readAuthority('tfc:pack/pack:1', 'stopped', request, completionId), { status: 409 });
  }
  const terminal = {
    ...closure,
    kind: 'terminal',
    terminalReceipt: {
      schema: 1,
      devId: 1,
      completionId,
      intentDigest: 'd'.repeat(64),
      committedRev: request.expectedRev + 2,
      status: 'review',
      recordedAt: 12345,
    },
  };
  response = terminal;
  assert.equal((await store.readAuthority('tfc:pack/pack:1', 'terminal', request, completionId)).kind, 'terminal');
  for (const patch of [
    { schema: 2 },
    { extra: true },
    { intentDigest: 'invalid' },
    { committedRev: request.expectedRev + 1 },
    { committedRev: 1.5 },
    { recordedAt: 0 },
    { recordedAt: Number.MAX_SAFE_INTEGER + 1 },
    { status: 'done' },
    { devId: 2 },
    { completionId: randomUUID() },
    { intentDigest: undefined },
  ]) {
    response = { ...terminal, terminalReceipt: { ...terminal.terminalReceipt, ...patch } };
    await assert.rejects(store.readAuthority('tfc:pack/pack:1', 'terminal', request, completionId), { status: 409 });
  }
});

test('Полный digest сохраняет прежние байты и различает отсутствие/пустую note', () => {
  const request = {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'pack',
    expectedRev: 2,
    claimIdentity: randomUUID(),
    executorId: 'freellmapi',
    profileId: 'ordinary-local-code-v1',
    branch: 'feat/fixture',
    invocation: randomUUID(),
  };
  const old = (note) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          1,
          request.queueId,
          1,
          1,
          'pack',
          2,
          request.executorId,
          request.profileId,
          request.branch,
          note,
          request.invocation,
          'pair:fixture',
          request.claimIdentity,
        ]),
      )
      .digest('hex');
  assert.equal(admissionDigest(1, request, { exclusive: true, pairOwner: 'pair:fixture' }), old(undefined));
  assert.equal(admissionDigest(1, { ...request, note: '' }, { exclusive: true, pairOwner: 'pair:fixture' }), old(''));
  assert.notEqual(old(undefined), old(''));
  assert.equal(authorityReadCapability({}), 'unsupported');
});

for (const enabled of [false, true])
  test('TaskService authority — default-off и builtin unsupported ' + enabled, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'task-authority-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const token = 'ocwu_' + randomBytes(32).toString('base64url'),
      file = join(dir, 'authority.json');
    writeFileSync(
      file,
      JSON.stringify({
        id: 'authority:fixture',
        role: 'authority',
        project: 'pack',
        tokenSha256: createHash('sha256').update(token).digest('hex'),
      }),
      { mode: 0o600 },
    );
    assert.ok(openTaskAuthority(file));
    const gateway = await bootTaskAuthorityFixture(dir, enabled ? file : undefined, undefined, undefined, 'builtin');
    t.after(gateway.stop);
    const target = '/task-authority/v1/tasks/' + encodeURIComponent('sqlite:pack/task:1') + '/verified-consume-receipt';
    const call = (headers = {}, suffix = target) =>
      fetch(gateway.origin + suffix, {
        method: 'POST',
        headers: { [TASK_AUTHORITY_HEADER]: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ schema: 1, request: { project: 'pack' } }),
      });
    assert.equal(
      (await call({}, target.replace('verified-consume-receipt', 'verified-closure-receipt'))).status,
      enabled ? 422 : 404,
    );
    const response = await call();
    assert.equal(response.status, enabled ? 422 : 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await call({ authorization: 'Bearer fixture' })).status, enabled ? 403 : 404);
    assert.equal((await call({}, target + '?kind=stopped')).status, 404);
    assert.equal(
      (await fetch(gateway.origin + '/auth/me', { headers: { authorization: 'Bearer ' + token } })).status,
      403,
    );
    if (enabled) {
      const raw = (
        path,
        headers = { [TASK_AUTHORITY_HEADER]: 'Bearer ' + token, 'content-type': 'application/json' },
      ) =>
        new Promise((resolve, reject) => {
          const req = http.request(gateway.origin, { path, method: 'POST', headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end('{}');
        });
      assert.equal(await raw(target.replace('/tasks/', '/a/../tasks/')), 404);
      assert.equal(await raw(target.replace('%3A', '%3a')), 400);
      assert.equal(
        await raw(target, [
          'Host',
          '127.0.0.1',
          TASK_AUTHORITY_HEADER,
          'Bearer ' + token,
          TASK_AUTHORITY_HEADER,
          'Bearer ' + token,
          'content-type',
          'application/json',
        ]),
        401,
      );
    }
  });
