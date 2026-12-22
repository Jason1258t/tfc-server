import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { bootAuthorityFixture, bootTaskAuthorityFixture } from './authority-http-fixture.mjs';

// Настоящие private HTTP listeners читают уже committed writer history; ответ не подменяется.
export async function exerciseWrittenClosureHttp({ dir, id, kind, request, completionId, expected }) {
  const root = mkdtempSync(join(dir, 'closure-http-')),
    ocwDir = join(root, 'ocw');
  mkdirSync(ocwDir);
  const hash = (x) => createHash('sha256').update(x).digest('hex');
  const upstream = 'tfcu_' + randomBytes(32).toString('base64url'),
    token = 'ocwu_' + randomBytes(32).toString('base64url');
  const packFile = join(root, 'pack.json'),
    ocwFile = join(root, 'ocw.json'),
    upstreamFile = join(root, 'upstream');
  const cfg = (id, key) => JSON.stringify({ id, role: 'authority', project: request.project, tokenSha256: hash(key) });
  writeFileSync(packFile, cfg('authority:closure-pack', upstream), { mode: 0o600 });
  writeFileSync(ocwFile, cfg('authority:closure-ocw', token), { mode: 0o600 });
  writeFileSync(upstreamFile, upstream, { mode: 0o600 });
  let pack, gateway;
  try {
    pack = await bootAuthorityFixture(dir, packFile);
    gateway = await bootTaskAuthorityFixture(ocwDir, ocwFile, pack.origin, upstreamFile);
    const ref = `tfc:pack/pack:${id}`,
      body = { schema: 1, kind, request, completionId };
    const packPath = `/task-authority/v1/tasks/${id}/verified-closure-receipt`,
      gatewayPath = `/task-authority/v1/tasks/${encodeURIComponent(ref)}/verified-closure-receipt`;
    const call = (origin, path, header, key, value = body, headers = {}) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { [header]: 'Bearer ' + key, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(value),
      });
    const canonical = await call(pack.origin, packPath, 'x-tfc-task-authority', upstream);
    assert.equal(canonical.status, 200);
    assert.equal(canonical.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await canonical.json(), expected);
    const response = await call(gateway.origin, gatewayPath, 'x-ocw-task-authority', token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const normalized = await response.json();
    assert.deepEqual(normalized, {
      schema: 1,
      protocol: 'task-authority/v1',
      kind,
      taskRef: ref,
      taskId: id,
      verifiedRequest: request,
      stateVersion: expected.stateVersion,
      completionId,
      controllerSpkiDerBase64: expected.controllerSpkiDerBase64,
      controllerSpkiSha256: expected.controllerSpkiSha256,
      closureProofSha256: expected.closureProofSha256,
      canonicalClosureReceiptSha256: expected.closureReceiptSha256,
    });
    for (const [patch, status] of [
      [{ completionId: randomUUID() }, 409],
      [{ kind: kind === 'stopped' ? 'terminal' : 'stopped' }, 409],
      [{ extra: true }, 400],
      [{ request: { ...request, note: (request.note ?? '') + ' changed' } }, 409],
      [{ request: { ...request, project: 'wrong-project' } }, 403],
    ]) {
      assert.equal(
        (await call(gateway.origin, gatewayPath, 'x-ocw-task-authority', token, { ...body, ...patch })).status,
        status,
      );
    }
    assert.equal(
      (await call(gateway.origin, gatewayPath, 'x-ocw-task-authority', 'ocwu_' + randomBytes(32).toString('base64url')))
        .status,
      403,
    );
    assert.equal(
      (
        await call(gateway.origin, gatewayPath, 'x-ocw-task-authority', token, body, {
          authorization: 'Bearer fixture',
        })
      ).status,
      403,
    );
    assert.equal(
      (await call(gateway.origin, gatewayPath + '?kind=stopped', 'x-ocw-task-authority', token)).status,
      404,
    );
    assert.equal(
      (await call(pack.origin, packPath, 'x-tfc-task-authority', upstream, { ...body, extra: true })).status,
      400,
    );
  } finally {
    await gateway?.stop();
    await pack?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}
