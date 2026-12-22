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
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify({ ...response, verifiedReceiptSha256: hash(canonicalReceiptJson(response)) })),
  );
  const store = openTaskStoreTfc({
    packBase: 'http://127.0.0.1:1',
    packToken: 'fixture-ordinary',
    authorityTokenFile: upstreamFile,
  });
  assert.equal((await store.readAuthority('tfc:pack/pack:1', 'consumed', request)).taskRef, 'tfc:pack/pack:1');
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
