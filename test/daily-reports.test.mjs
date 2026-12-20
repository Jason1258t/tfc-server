import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inputFields } from '../pack-server/lib/daily-reports.mjs';
import { openKeys } from '../pack-server/lib/keys.mjs';
import { DAILY_REPORT_AUTH_HEADER, openDailyReportKeys } from '../pack-server/lib/daily-report-keys.mjs';
import { proxyDev } from '../pack-server/lib/ocw-proxy.mjs';

const { input } = JSON.parse(
  await readFile(new URL('./fixtures/daily-report-delivery.fixture.json', import.meta.url), 'utf8'),
);

test('validates exact producer envelope; rejects unknown, malformed or oversized fields', () => {
  assert.deepEqual(inputFields(input), input);
  for (const edit of [
    (body) => (body.schemaVersion = '1'),
    (body) => (body.note = 'obsolete contract'),
    (body) => (body.key = 'daily-worker-report-v1-unbound-id'),
    (body) => (body.links = 'not-an-array'),
    (body) => (body.links = ['https://example.test/not-a-dev-reference']),
    (body) => (body.links = Array(11).fill('#1')),
    (body) => (body.metadata = { source: 'scheduler', extra: 'opaque field' }),
    (body) => (body.payload.schemaVersion = 1),
    (body) => (body.payload.note = 'opaque field'),
    (body) => (body.payload.provenance.coverage.sourceUnavailable = []),
    (body) => (body.payload.totals.attempts += 1),
    (body) => (body.payload.periodEnd += 60_000),
    (body) => (body.payload.periodStart += 60_000),
    (body) => (body.payload.entries[0].reason = 'A free-form reason is inappropriate.'),
    (body) => (body.payload.entries[0].attemptId = '2#1'),
    (body) => (body.payload.entries[0].finishedAt = body.payload.periodEnd),
    (body) => (body.payload.extra = 'x'.repeat(65 * 1024)),
  ]) {
    const body = structuredClone(input);
    edit(body);
    assert.throws(() => inputFields(body), { status: 400 });
  }
});

test('legacy compatibility proxy never forwards the dedicated credential header', async (t) => {
  const listen = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const seen = [];
  const upstream = await listen(
    createHttpServer((req, res) => {
      seen.push({
        path: req.url,
        authorization: req.headers.authorization,
        scoped: req.headers[DAILY_REPORT_AUTH_HEADER],
      });
      req.resume();
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{}');
    }),
  );
  const gateway = await listen(
    createHttpServer((req, res) => {
      void proxyDev(req, res, upstream);
    }),
  );
  const response = await fetch(`${gateway}/dev/daily-reports`, {
    method: 'POST',
    headers: {
      [DAILY_REPORT_AUTH_HEADER]: `Bearer tfc_daily_000000000000_${'x'.repeat(43)}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(response.status, 401);
  assert.deepEqual(seen, [{ path: '/dev/daily-reports', authorization: undefined, scoped: undefined }]);
});

const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

test('local HTTP/SQLite: operator-only typed portal, service receipt, and safe retry after restart', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'daily-reports-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const transfer = await mkdtemp(join(tmpdir(), 'daily-test-transfer-'));
  t.after(() => rm(transfer, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../pack-server/cli.mjs', import.meta.url));
  const runCli = (...args) =>
    promisify(execFile)(process.execPath, [cli, 'daily-report-key', ...args], {
      env: { DATA_DIR: temp, PATH: process.env.PATH },
    });
  const keys = ['admin', 'player', 'worker'].map((role) => ({
    id: role,
    role,
    name: role,
    hash: createHash('sha256').update(`fixture-${role}`).digest('hex'),
  }));
  await writeFile(join(temp, 'keys.json'), JSON.stringify(keys));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture' };
  const certURL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
  const checksURL = 'https://firebaseappcheck.googleapis.com/v1/jwks';
  await writeFile(
    join(temp, 'preload.mjs'),
    `globalThis.fetch = async (url) => {
      if (String(url) === ${JSON.stringify(certURL)}) return Response.json({fixture: ${JSON.stringify(pub)}});
      if (String(url) === ${JSON.stringify(checksURL)}) return Response.json({keys: [${JSON.stringify(jwk)}]});
      throw Error('unapproved network request in fixture');
    };`,
  );
  function jwt(custom) {
    const value = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode({
      aud: 'daily-local',
      iss: 'https://securetoken.google.com/daily-local',
      sub: 'daily-fixture-owner',
      exp: Math.floor(Date.now() / 1000) + 60,
      ...custom,
    })}`;
    return `${value}.${sign('RSA-SHA256', Buffer.from(value), privateKey).toString('base64url')}`;
  }
  const appCheck = jwt({ aud: ['projects/24680'], iss: 'https://firebaseappcheck.googleapis.com/24680' });
  const operator = jwt({ role: 'admin', player: true });
  const siteAdminOnly = jwt({ role: 'admin' });
  const sitePlayer = jwt({ role: 'player', player: true });
  async function launch() {
    const reservation = createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const { port } = reservation.address();
    await new Promise((resolve) => reservation.close(resolve));
    const child = spawn(
      process.execPath,
      ['--import', join(temp, 'preload.mjs'), fileURLToPath(new URL('../pack-server/server.mjs', import.meta.url))],
      {
        env: {
          HOME: temp,
          PATH: process.env.PATH,
          HOST: '127.0.0.1',
          PORT: String(port),
          DATA_DIR: temp,
          REPO_DIR: temp,
          REPO_MANAGED: '0',
          AUTO_BUILD: 'off',
          FIREBASE_PROJECT_ID: 'daily-local',
          APP_CHECK_PROJECT_NUMBER: '24680',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let log = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (text) => {
        if (log.length < 65_536) log += text;
      });
    }
    let closed = false;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const stop = async () => {
      if (!closed) {
        closed = true;
        child.kill();
        await exited;
      }
    };
    t.after(stop);
    async function send(
      url,
      {
        method = 'GET',
        token,
        data,
        attestation = appCheck,
        scoped = token?.startsWith('tfc_daily_'),
        ordinary = null,
      } = {},
    ) {
      const http = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: {
          ...(token ? { [scoped ? 'X-TFC-Daily-Report-Authorization' : 'Authorization']: `Bearer ${token}` } : {}),
          ...(ordinary !== null ? { Authorization: `Bearer ${ordinary}` } : {}),
          ...(token?.includes('.') && attestation ? { 'X-Firebase-AppCheck': attestation } : {}),
          ...(data ? { 'Content-Type': 'application/json' } : {}),
        },
        body: data ? JSON.stringify(data) : undefined,
        signal: AbortSignal.timeout(3000),
      });
      return [http.status, await http.json()];
    }
    for (let attempt = 0; ; attempt++) {
      try {
        assert.equal((await send('/health'))[0], 200);
        break;
      } catch (error) {
        if (attempt === 99 || child.exitCode !== null) throw error;
        await sleep(20);
      }
    }
    return { send, stop, log: () => log };
  }
  const path = '/dev/daily-reports';
  const { send, stop, log } = await launch();
  const post = (sender, token, data = input) => sender(path, { method: 'POST', token, data });
  const missing = `tfc_daily_000000000000_${'a'.repeat(43)}`;
  assert.equal((await post(send, missing))[0], 401);

  const output = join(transfer, 'fixture-delivery');
  const issue = await runCli('add', 'Synthetic delivery', '--out', output, '--ttl-days', '1');
  const scoped = (await readFile(output, 'utf8')).trim();
  assert.match(scoped, /^tfc_daily_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  assert.ok(!issue.stdout.includes(scoped) && !issue.stderr.includes(scoped), 'one-time secret leaked in CLI');
  assert.match(issue.stdout, /[a-f0-9]{12}/);
  const registry = openDailyReportKeys(temp);
  const [record] = await registry.list();
  assert.equal(record.name, 'Synthetic delivery');
  assert.equal(Date.parse(record.expiresAt) - Date.parse(record.createdAt), 86_400_000);
  const storedPath = join(temp, 'daily-report-delivery-keys', `${record.id}.json`);
  assert.ok(!(await readFile(storedPath, 'utf8')).includes(scoped));
  assert.equal(await openKeys(temp).check(`Bearer ${scoped}`), null, 'legacy key registry must not see the identity');
  assert.ok(!(await runCli('list')).stdout.includes(scoped));
  assert.equal((await send(path, { method: 'POST', data: input, token: scoped, scoped: false }))[0], 403);
  assert.equal((await send(path, { method: 'POST', data: input, token: scoped, ordinary: 'fixture-admin' }))[0], 403);
  assert.equal((await send(path, { method: 'POST', data: input, token: 'fixture-admin', scoped: true }))[0], 401);

  await assert.rejects(() => runCli('add', 'Synthetic delivery', '--out', output), 'must not overwrite escrow');
  for (const [pathname, method] of [
    [path, 'GET'],
    [path, 'PUT'],
    [path, 'OPTIONS'],
    [`${path}?fixture=1`, 'POST'],
    [`${path}/`, 'POST'],
    ['/dev//daily-reports', 'POST'],
    ['/dev/tasks', 'POST'],
    ['/dev/worker', 'GET'],
    ['/dev/worker/executors/main/pause', 'POST'],
    ['/auth/me', 'GET'],
    ['/admin/keys', 'GET'],
    ['/health', 'GET'],
  ])
    assert.equal((await send(pathname, { method, token: scoped }))[0], 403, `${method} ${pathname}`);
  const original = JSON.parse(await readFile(storedPath, 'utf8'));
  const yesterday = Date.now() - 172_800_000;
  const [badRow, expiredRow] = [
    { ...original, role: 'admin' },
    {
      ...original,
      createdAt: new Date(yesterday).toISOString(),
      expiresAt: new Date(yesterday + 86_400_000).toISOString(),
    },
  ];
  for (const invalid of [badRow, expiredRow, { ...original, fallbackRole: 'worker' }]) {
    await writeFile(storedPath, JSON.stringify(invalid), { mode: 0o600 });
    assert.equal((await post(send, scoped))[0], 401);
  }
  await writeFile(storedPath, JSON.stringify(original), { mode: 0o600 });
  await chmod(storedPath, 0o644);
  assert.equal((await post(send, scoped))[0], 401);
  await chmod(storedPath, 0o600);
  for (const token of ['fixture-player', 'fixture-worker', sitePlayer, siteAdminOnly]) {
    assert.equal((await send(path, { token }))[0], 403);
    assert.equal((await post(send, token))[0], 403);
  }
  assert.equal((await send(path))[0], 401);
  assert.equal((await post(send))[0], 401);
  assert.equal((await send(path, { token: operator, attestation: null }))[0], 401);
  assert.equal((await post(send, operator))[0], 403);
  assert.equal((await post(send, 'fixture-admin', { ...input, payload: {} }))[0], 400);
  const made = await send('/dev/tasks', {
    method: 'POST',
    token: 'fixture-admin',
    data: { title: 'Synthetic task', kind: 'feature', status: 'todo' },
  });
  assert.equal(made[0], 201);
  assert.equal(made[1].task.id, 1);
  const sends = await Promise.all(Array.from({ length: 5 }, () => post(send, scoped)));
  assert.equal(sends.filter(([status]) => status === 201).length, 1);
  assert.equal(sends.filter(([status]) => status === 200).length, 4);
  const id = sends[0][1].report.id;
  assert.ok(sends.every(([, receipt]) => receipt.report.id === id));
  assert.deepEqual(Object.keys(sends[0][1].report), ['id']);
  assert.equal(
    (
      await post(send, 'fixture-admin', {
        ...input,
        payload: {
          ...input.payload,
          generatedAt: input.payload.generatedAt + 1,
          provenance: { ...input.payload.provenance, generatedAt: input.payload.generatedAt + 1 },
        },
      })
    )[0],
    409,
  );

  const [listStatus, list] = await send(path, { token: operator });
  assert.equal(listStatus, 200);
  assert.equal(list.reports.length, 1);
  const listed = list.reports[0];
  assert.deepEqual(
    Object.keys(listed).sort(),
    [
      'id',
      'date',
      'periodStart',
      'periodEnd',
      'timeZone',
      'tasksCount',
      'attemptsCount',
      'outcome',
      'acceptance',
      'partial',
      'missingData',
      'devIds',
      'evidenceIds',
      'createdAt',
    ].sort(),
  );
  assert.equal(listed.id, id);
  assert.equal(listed.tasksCount, 1);
  assert.equal(listed.attemptsCount, 2);
  assert.equal(listed.outcome, 'failed');
  assert.equal(listed.acceptance, 'unknown');
  assert.equal(listed.missingData, true);
  assert.equal(listed.partial, true);
  assert.deepEqual(listed.devIds, [1]);
  assert.deepEqual(listed.evidenceIds, ['#1', 'doc:150']);

  const [detailStatus, detail] = await send(`${path}/${id}`, { token: operator });
  assert.equal(detailStatus, 200);
  assert.deepEqual(detail.report.tasks, [{ id: 1, title: 'Synthetic task', status: 'todo', area: null }]);
  assert.deepEqual(
    detail.report.attempts.map(({ id, outcome }) => [id, outcome]),
    [
      ['1#2', 'passed'],
      ['1#1', 'failed'],
    ],
  );
  assert.equal(detail.report.evidence.length, 2);
  assert.equal(Object.hasOwn(detail.report, 'payload'), false);
  assert.match(detail.report.note, /Не все источники/);
  assert.equal((await send(`${path}/${id}/extra`, { token: operator }))[0], 404);
  assert.equal((await send(`${path}/xxxxxxxxxxxxxxxxxxxx`, { token: operator }))[0], 404);
  assert.equal((await send(`${path}/${id}`, { token: sitePlayer }))[0], 403);
  assert.equal((await send(`${path}/${id}`, { token: scoped }))[0], 403);

  // Backfilled historical dates do not reorder the portal by commit time.
  const earlier = structuredClone(input);
  const day = 86_400_000;
  earlier.key = earlier.key.replace('2026-06-15', '2026-06-14');
  earlier.payload.reportKey = earlier.key;
  earlier.payload.date = '2026-06-14';
  for (const key of ['periodStart', 'periodEnd', 'generatedAt']) earlier.payload[key] -= day;
  earlier.payload.provenance.generatedAt -= day;
  for (const entry of earlier.payload.entries) entry.finishedAt -= day;
  assert.equal((await post(send, 'fixture-admin', earlier))[0], 201);
  const [, newest] = await send(`${path}?limit=1`, { token: operator });
  assert.deepEqual(
    newest.reports.map((report) => report.id),
    [id],
  );

  await stop();
  assert.ok(!log().includes(scoped), 'scope secret leaked in Pack logs');
  const next = await launch();
  const retry = await post(next.send, scoped);
  assert.deepEqual(retry, [200, { report: { id }, existed: true }]);
  const [, reloaded] = await next.send(`${path}/${id}`, { token: operator });
  assert.deepEqual(reloaded, detail);
  const revoked = await runCli('revoke', record.id);
  assert.ok(!revoked.stdout.includes(scoped) && !revoked.stderr.includes(scoped));
  assert.equal((await post(next.send, scoped))[0], 401);
  assert.equal((await next.send(path, { token: operator }))[0], 200);
  assert.equal((await post(next.send, 'fixture-admin'))[0], 200);
  await next.stop();
  assert.ok(!next.log().includes(scoped), 'scope secret leaked in Pack logs after restart');
});
