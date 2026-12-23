import { bootAuthorityFixture, bootTaskAuthorityFixture } from './authority-http-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { openAuthorityHttp, AUTHORITY_HEADER } from '../pack-server/lib/authority-http.mjs';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openDev } from '../pack-server/lib/dev.mjs';
import { canonicalReceiptJson } from '../pack-server/lib/authority-consume-receipt.mjs';

export async function exerciseAuthorityReceipt({
  dir,
  taskId,
  claimIdentity,
  invocation,
  rotatedOptions,
  frozenRequest,
}) {
  // HTTP-адаптер использует реальный openDev; рабочие HTTP-ключи не подключаются.
  let dev = openDev(dir, { authorityReceiptPrincipal: 'receipt-reader' });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      const [status, body] = await dev.route(
        req.method,
        url.pathname.slice(1).split('/'),
        url.searchParams,
        {},
        { via: 'key', role: req.headers['x-test-role'] ?? 'authority', id: req.headers.authorization },
      );
      res.writeHead(status).end(JSON.stringify(body));
    } catch (e) {
      res.writeHead(e.status ?? 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const path = `/tasks/${taskId}/authority-consume-receipt?claimIdentity=${claimIdentity}&invocation=${invocation}`;
  const get = (suffix = path, key = 'receipt-reader', role = 'authority') =>
    fetch(`http://127.0.0.1:${server.address().port}${suffix}`, {
      headers: { authorization: key, 'x-test-role': role },
    });
  let db;
  try {
    const token = 'tfcu_' + randomBytes(32).toString('base64url');
    const file = join(dir, 'authority-fixture.json');
    const expectedProject = dev.getTask(taskId).project;
    writeFileSync(
      file,
      JSON.stringify({
        id: 'authority:fixture',
        role: 'authority',
        project: expectedProject,
        tokenSha256: createHash('sha256').update(token).digest('hex'),
      }),
      { mode: 0o600 },
    );
    const transport = openAuthorityHttp(file);
    const req = {
      method: 'GET',
      url: `/task-authority/v1/tasks/${taskId}/consume-receipt?claimIdentity=${claimIdentity}&invocation=${invocation}`,
      headers: {},
      headersDistinct: { [AUTHORITY_HEADER]: ['Bearer ' + token] },
    };
    const authorized = transport.authorize(req);
    const transportDev = openDev(dir, { authorityReceiptPrincipal: transport.principal.id });
    try {
      const [, result] = await transportDev.route(
        'GET',
        authorized.parts,
        authorized.params,
        null,
        transport.principal,
      );
      transport.checkResult(result);
      // Настоящий server.mjs читает уже committed fixture; paired bootstrap не включается.
      for (const project of [expectedProject, 'other']) {
        writeFileSync(
          file,
          JSON.stringify({
            id: 'authority:fixture',
            role: 'authority',
            project,
            tokenSha256: createHash('sha256').update(token).digest('hex'),
          }),
        );
        const child = await bootAuthorityFixture(dir, file);
        try {
          const response = await fetch(child.origin + req.url, { headers: { [AUTHORITY_HEADER]: 'Bearer ' + token } });
          assert.equal(response.status, project === expectedProject ? 200 : 403);
          assert.equal(response.headers.get('cache-control'), 'no-store');
          if (project === expectedProject) assert.deepEqual(await response.json(), result);
          if (project === expectedProject) {
            const verifiedPath = `/task-authority/v1/tasks/${taskId}/verified-consume-receipt`;
            const verified = await fetch(child.origin + verifiedPath, {
              method: 'POST',
              headers: { [AUTHORITY_HEADER]: 'Bearer ' + token, 'content-type': 'application/json' },
              body: JSON.stringify({ schema: 1, request: frozenRequest }),
            });
            assert.equal(verified.status, 200);
            const canonical = await verified.json();
            assert.deepEqual(canonical.verifiedRequest, frozenRequest);
            for (const patch of [
              { executorId: 'main' },
              { profileId: 'changed' },
              { branch: 'feat/changed' },
              { note: '' },
              { note: 'changed' },
            ]) {
              if (Object.entries(patch).every(([k, v]) => frozenRequest[k] === v)) continue;
              assert.equal(
                (
                  await fetch(child.origin + verifiedPath, {
                    method: 'POST',
                    headers: { [AUTHORITY_HEADER]: 'Bearer ' + token, 'content-type': 'application/json' },
                    body: JSON.stringify({ schema: 1, request: { ...frozenRequest, ...patch } }),
                  })
                ).status,
                409,
              );
            }
            const gatewayDir = join(dir, 'gateway-fixture');
            mkdirSync(gatewayDir);
            const gatewayToken = 'ocwu_' + randomBytes(32).toString('base64url');
            const gatewayFile = join(gatewayDir, 'authority.json'),
              upstreamToken = join(gatewayDir, 'upstream-token');
            writeFileSync(
              gatewayFile,
              JSON.stringify({
                id: 'authority:root',
                role: 'authority',
                project: expectedProject,
                tokenSha256: createHash('sha256').update(gatewayToken).digest('hex'),
              }),
              { mode: 0o600 },
            );
            writeFileSync(upstreamToken, token, { mode: 0o600 });
            const gateway = await bootTaskAuthorityFixture(gatewayDir, gatewayFile, child.origin, upstreamToken);
            try {
              const ref = `tfc:pack/pack:${taskId}`;
              const path = `/task-authority/v1/tasks/${encodeURIComponent(ref)}/verified-consume-receipt`;
              const call = (request = frozenRequest, headers = {}) =>
                fetch(gateway.origin + path, {
                  method: 'POST',
                  headers: {
                    'x-ocw-task-authority': 'Bearer ' + gatewayToken,
                    'content-type': 'application/json',
                    ...headers,
                  },
                  body: JSON.stringify({ schema: 1, request }),
                });
              const ok = await call();
              assert.equal(ok.status, 200);
              const normalized = await ok.json();
              assert.equal(normalized.taskRef, ref);
              assert.equal(normalized.taskId, taskId);
              assert.equal(canonical.taskId, taskId);
              assert.deepEqual(normalized.verifiedRequest, frozenRequest);
              assert.equal(normalized.canonicalReceiptSha256, canonical.canonicalReceiptSha256);
              assert.equal('historicalScope' in normalized, false);
              assert.equal(
                (await call({ ...frozenRequest, note: (frozenRequest.note ?? '') + ' changed' })).status,
                409,
              );
              assert.equal((await call(frozenRequest, { authorization: 'Bearer fixture' })).status, 403);
              assert.equal(
                (await fetch(gateway.origin + '/auth/me', { headers: { authorization: 'Bearer ' + gatewayToken } }))
                  .status,
                403,
              );
            } finally {
              await gateway.stop();
            }
          }

          const generic = await fetch(child.origin + '/dev/worker', { headers: { authorization: 'Bearer ' + token } });
          assert.equal(generic.status, 403);
        } finally {
          await child.stop();
        }
      }
      assert.throws(
        () => transport.checkResult({ ...result, startReceipt: { ...result.startReceipt, project: 'other' } }),
        { status: 403 },
      );
    } finally {
      transportDev.close();
      unlinkSync(file);
    }
    db = new DatabaseSync(join(dir, 'dev.db'));
    const response = await get();
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.kind, 'consumed');
    assert.equal(receipt.invocation, invocation);
    assert.equal(
      canonicalReceiptJson({ z: 2, a: { b: 1, a: 0 }, s: [{ z: 'я', a: true }, null] }),
      '{"a":{"a":0,"b":1},"s":[{"a":true,"z":"я"},null],"z":2}',
    );
    const { receiptSha256, ...unsigned } = receipt;
    assert.equal(receiptSha256, createHash('sha256').update(canonicalReceiptJson(unsigned)).digest('hex'));
    assert.equal(
      receipt.controllerSpkiSha256,
      createHash('sha256').update(Buffer.from(receipt.controllerSpkiDerBase64, 'base64')).digest('hex'),
    );
    assert.deepEqual(await (await get()).json(), receipt);
    for (const key of ['local-controller', 'admission:local', 'fixture-admin', 'other'])
      assert.equal((await get(path, key)).status, 403);
    for (const role of ['worker', 'admin', 'site']) assert.equal((await get(path, 'receipt-reader', role)).status, 403);
    assert.equal((await get(path + '&invocation=' + invocation)).status, 400);
    assert.equal((await get('/tasks/' + taskId)).status, 403);
    assert.equal((await get('/tasks/' + taskId, 'wrong-authority')).status, 403);
    for (const sql of [
      "update ordinary_launch set closed='revoked'",
      'update worker_reconcile_control set revoked_at=1',
      "update task_admissions set digest='tampered'",
      "update ordinary_pair_receipt set statement=statement || ' '",
      "update ordinary_pair_receipt set owner='pair:tampered'",
      'update ordinary_launch set consumed=0',
    ]) {
      const table = sql.split(' ')[1];
      const rows = db.prepare('select rowid as restore_rowid,* from ' + table).all();
      try {
        db.exec(sql);
        assert.equal((await get()).status, 409, sql);
      } finally {
        for (const row of rows) {
          const { restore_rowid, ...fields } = row;
          const names = Object.keys(fields);
          db.prepare('update ' + table + ' set ' + names.map((k) => k + '=?').join(',') + ' where rowid=?').run(
            ...names.map((k) => fields[k]),
            restore_rowid,
          );
        }
      }
    }
    // Новая текущая конфигурация не заменяет исторический ключ пары.
    dev.close();
    dev = openDev(dir, {
      authorityReceiptPrincipal: 'receipt-reader',
      ...rotatedOptions,
      ordinaryCheckPolicy: undefined,
      attestAdmissionPair: undefined,
    });
    assert.notEqual(
      rotatedOptions.ordinaryEvidenceKeys.controller.export({ type: 'spki', format: 'der' }).toString('base64'),
      receipt.controllerSpkiDerBase64,
    );
    assert.deepEqual(await (await get()).json(), receipt);
    dev.close();
    dev = openDev(dir, {});
    assert.equal((await get()).status, 404);
  } finally {
    db?.close();
    try {
      dev.close();
    } catch {
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
}
