import { bootAuthorityFixture } from './authority-http-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, linkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { openAuthorityHttp, AUTHORITY_HEADER } from '../pack-server/lib/authority-http.mjs';

for (const enabled of [false, true])
  test('HTTP Pack — отдельное чтение квитанций ' + enabled, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'authority-http-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const token = 'tfcu_' + randomBytes(32).toString('base64url');
    const file = join(dir, 'authority.json');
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
    const { origin, stop } = await bootAuthorityFixture(dir, enabled ? file : undefined);
    t.after(stop);
    const claim = randomUUID(),
      invocation = randomUUID();
    const path = `/task-authority/v1/tasks/1/consume-receipt?claimIdentity=${claim}&invocation=${invocation}`;
    const request = (target = path, headers = { [AUTHORITY_HEADER]: 'Bearer ' + token }, method = 'GET') =>
      new Promise((resolve, reject) => {
        const req = http.request(origin, { path: target, method, headers }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['cache-control'] }));
        });
        req.on('error', reject);
        req.end();
      });
    assert.deepEqual(await request(), { status: enabled ? 409 : 404, cache: 'no-store' });
    assert.equal((await request('/dev/worker', { authorization: 'Bearer ' + token })).status, 403);
    for (const [target, headers, method, status] of [
      [path, {}, 'GET', 401],
      [path, { [AUTHORITY_HEADER]: 'Bearer tfcu_' + randomBytes(32).toString('base64url') }, 'GET', 403],
      [path, { [AUTHORITY_HEADER]: 'Bearer ' + token, authorization: 'Bearer fixture' }, 'GET', 403],
      [path, { [AUTHORITY_HEADER]: 'Bearer ' + token, 'content-length': '1' }, 'GET', 400],
      [path, { [AUTHORITY_HEADER]: 'Bearer ' + token }, 'POST', 405],
      [path + '&invocation=' + invocation, { [AUTHORITY_HEADER]: 'Bearer ' + token }, 'GET', 404],
      [path.replace('/tasks/', '/a/../tasks/'), { [AUTHORITY_HEADER]: 'Bearer ' + token }, 'GET', 404],
      [path.replace('/tasks/', '/%74asks/'), { [AUTHORITY_HEADER]: 'Bearer ' + token }, 'GET', 404],
      ['/dev/worker', { [AUTHORITY_HEADER]: 'Bearer ' + token }, 'GET', 404],
      [
        path,
        ['Host', '127.0.0.1', AUTHORITY_HEADER, 'Bearer ' + token, AUTHORITY_HEADER, 'Bearer ' + token],
        'GET',
        401,
      ],
    ]) {
      const result = await request(target, headers, method);
      assert.equal(result.status, enabled ? status : 404);
      assert.equal(result.cache, 'no-store');
    }
    assert.equal(
      (
        await request(
          '/task-authority/v1/tasks/1/verified-closure-receipt',
          { [AUTHORITY_HEADER]: 'Bearer ' + token, 'content-type': 'application/json' },
          'POST',
        )
      ).status,
      enabled ? 400 : 404,
    );
    if (enabled) {
      await assert.rejects(bootAuthorityFixture(dir, file, 'http://127.0.0.1:1'), /Изолированный Pack не запустился/);
      assert.ok(openAuthorityHttp(file));
      const sym = join(dir, 'sym'),
        hard = join(dir, 'hard');
      symlinkSync(file, sym);
      assert.throws(() => openAuthorityHttp(sym));
      linkSync(file, hard);
      assert.throws(() => openAuthorityHttp(file));
      rmSync(hard);
      chmodSync(file, 0o644);
      assert.throws(() => openAuthorityHttp(file));
    }
  });
