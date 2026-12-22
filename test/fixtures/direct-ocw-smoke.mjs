// Изолированный запуск с явно выбранной копией opencode-worker и временным тестовым сертификатом.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAuth } from '../../ocw-server/lib/auth.mjs';
import { openDev } from '../../pack-server/lib/dev.mjs';
const { createTaskServiceReconciliation } = await import(
  join(process.env.OCW_WORKER_DIR, 'task-service-reconciliation.mjs')
);
const { terminalIntent } = await import(join(process.env.OCW_WORKER_DIR, 'terminal-reconciliation.mjs'));
const { Store } = await import(join(process.env.OCW_WORKER_DIR, 'store.mjs'));
const { createControl, controlServer } = await import(join(process.env.OCW_WORKER_DIR, 'worker-control.mjs'));
const { DirectChannel } = await import(join(process.env.OCW_WORKER_DIR, 'direct-channel.mjs'));
const { createTaskServiceClient } = await import(join(process.env.OCW_WORKER_DIR, 'task-service-client.mjs'));
import { mkdtempSync, readFileSync as file, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const dir = mkdtempSync('/tmp/ocw1055-run-'),
  auth = openAuth(dir),
  controller = await auth.add('controller', 'site', 'test'),
  daemon = await auth.add('daemon', 'worker', 'test'),
  admin = (await auth.add('admin', 'admin', 'test')).key;
// Только для стенда: имитируем два независимых источника. До их согласия менять статус запрещено.
const mode = process.argv[2];
const v3 = mode === 'v3' || mode === 'v3-lost';
const ordinary = v3 ? await import('./direct-ordinary.mjs') : null;
const queueId = randomUUID();
const claimIdentity = randomUUID();
let locked = false,
  verified = false;
let dev = openDev(dir + '/pack', {
  admissionPrincipal: 'trusted',
  authorizeReconciliationController: (key) => key.id === 'trusted',
  authorizeReconciliationControl: (key) => key.id === 'trusted',
  verifyAdmissionExclusion: (binding) => locked && binding.start.claimIdentity === claimIdentity,
  verifyReconciliationAuthority: (binding) =>
    verified && binding.start.claimIdentity === claimIdentity
      ? {
          kind: 'releasable',
          safeTerminal: true,
          noCompetingClaim: true,
          safeToReturn: true,
        }
      : null,
});
const who = {
  via: 'key',
  role: 'worker',
  id: 'trusted',
  name: v3 ? 'ocworker' : 'Service',
};
const [, { task }] = await dev.route(
  'POST',
  ['tasks'],
  new URLSearchParams(),
  {
    status: 'queued',
    project: 'example',
    title: 'Проверка',
    ...(v3 && { checklist: [ordinary.criterion] }),
  },
  { ...who, role: 'admin' },
);
const scenario = v3 && ordinary.prepare({ task, queueId, claimIdentity, who });
if (v3) {
  dev.close();
  dev = openDev(dir + '/pack', scenario.options);
}
let grants = 0,
  commits = 0;
const paths = [];
let beforeReply;
const pack = createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://local');
    paths.push(u.pathname);
    let raw = '';
    for await (const b of req) raw += b;
    const [code, result] = await dev.route(
      req.method,
      u.pathname.split('/').slice(2),
      u.searchParams,
      raw ? JSON.parse(raw) : {},
      who,
    );
    if (u.pathname.endsWith('/reconcile-launch') && result.launch) {
      grants++;
      if (mode === 'v3-lost') return res.destroy();
    }
    if (u.pathname.endsWith('/reconcile-attempt-ordered') && result.receipt) commits++;
    if (
      u.pathname.endsWith('/reconcile-attempt-ordered') ||
      (mode === 'v3-lost' &&
        u.pathname.endsWith('/reconciliation-revoke') &&
        paths.filter((x) => x === u.pathname).length === 1) ||
      (u.pathname.endsWith('/start-admitted') && paths.filter((x) => x === u.pathname).length === 1)
    )
      return res.destroy();
    if (beforeReply && u.pathname.endsWith('/admitted-receipt')) {
      const action = beforeReply;
      beforeReply = null;
      await action();
    }
    res.writeHead(code);
    res.end(JSON.stringify(result));
  } catch (e) {
    console.error(e.message);
    res.writeHead(e.status || 500);
    res.end('{}');
  }
});
const listen = async (s, host = '127.0.0.1') => {
  s.listen(0, host);
  await once(s, 'listening');
  return String(s.address().port);
};
const free = async () => {
  const s = createServer();
  const p = await listen(s);
  s.close();
  return p;
};
const c = process.env.NODE_EXTRA_CA_CERTS,
  k = process.env.OCW_TEST_KEY,
  store = new Store(process.env.OCW_TEST_STATISTICS === '1' ? join(dir, 'worker.db') : ':memory:'),
  opened = Promise.withResolvers();
const worker = {
  store,
  model: {},
  publishSnapshot: async () => opened.resolve(),
};
const control = createControl(worker, 'main'),
  grpc = controlServer(control, { cert: file(c), ca: file(c), key: file(k) });
let authenticatedCalls = 0;
grpc.on('stream', (stream, headers) => {
  if (stream.session.socket.authorized && headers[':path'].endsWith('/GetState')) authenticatedCalls++;
});
const port = await free(),
  ws = await free();
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: fileURLToPath(new URL('../../ocw-server/', import.meta.url)),
  env: {
    OCW_PORT: port,
    OCW_DATA_DIR: dir,
    WORKER_GRPC_HOST: 'localhost',
    WORKER_GRPC_PORT: await listen(grpc, 'localhost'),
    WORKER_GRPC_CA: c,
    WORKER_GRPC_KEY: k,
    WORKER_GRPC_CERT: c,
    OCW_WS_HOST: '127.0.0.1',
    OCW_WS_PORT: ws,
    OCW_WS_WORKER_KEY: 'test',
    OCW_WS_CERT: c,
    OCW_WS_KEY: k,
    OCW_ADMISSION_KEY_ID: daemon.id,
    OCW_RECONCILIATION_KEY_ID: controller.id,
    OCW_TASKS_ADAPTER: 'tfc',
    OCW_PACK_BASE: 'http://127.0.0.1:' + (await listen(pack)),
    OCW_PACK_TOKEN: 'test',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const abort = new AbortController();
try {
  await once(child.stdout, 'data');
  const url = 'http://127.0.0.1:' + port,
    client = createTaskServiceClient({
      url,
      token: daemon.key,
      project: 'example',
      instanceId: 'main',
    });
  const current = await client.get('tfc:pack/pack:' + task.id);
  const channel = new DirectChannel({
    url: 'wss://127.0.0.1:' + ws + '/ocw/events',
    token: 'test',
  });
  channel.worker = worker;
  channel.control = control;
  const done = channel.stream('', () => {}, abort.signal);
  await Promise.race([opened.promise, done]);
  const executorId = v3 ? 'freellmapi' : 'main',
    profileId = v3 ? 'ordinary-local-code-v1' : 'ordinary-free',
    generation = task.queueGeneration,
    expectedRev = task.rev;
  async function checkStatistics() {
    assert.equal(channel.statisticsProtocol, 'statistics-v1');
    const headers = { authorization: 'Bearer ' + admin };
    const endpoint = url + '/dev/worker/statistics?workerEpoch=';
    assert.equal((await fetch(endpoint + control.workerEpoch)).status, 401);
    assert.equal((await fetch(endpoint + (control.workerEpoch + 1), { headers })).status, 409);
    let response;
    const until = Date.now() + 6000;
    do {
      await new Promise((resolve) => setTimeout(resolve, 75));
      response = await fetch(endpoint + control.workerEpoch, { headers });
    } while (response.status === 204 && Date.now() < until);
    assert.equal(response.status, 200);
    const sample = await response.json();
    assert.equal(sample.workerEpoch, control.workerEpoch);
    assert.equal(sample.cursor.seq, 1);
    assert.deepEqual(await (await fetch(url + '/dev/stats', { headers })).json(), { stats: sample.stats });
  }
  let verifyStatistics = process.env.OCW_TEST_STATISTICS === '1';
  const publish = async () => {
    await channel.publish({
      statisticsProtocol: channel.statisticsProtocol,
      stateVersion: control.version(),
      paused: false,
      instances: [
        {
          id: executorId,
          paused: false,
          role: 'primary',
          provider: 'fixture',
          name: 'main',
          status: 'busy',
          queueLen: 0,
        },
      ],
      currentByExecutor: {
        [executorId]: {
          queueId,
          devId: task.id,
          project: 'example',
          attempts: 1,
          queueGeneration: generation,
          executorId,
          executionProfileId: profileId,
          trackerRev: expectedRev,
        },
      },
    });
    if (verifyStatistics) {
      verifyStatistics = false;
      await checkStatistics();
    }
  };
  await publish();
  if (v3) {
    await scenario.run({
      url,
      daemon,
      controller,
      dev,
      terminalIntent,
      executorId,
      profileId,
      lost: mode === 'v3-lost',
    });
    assert.ok(authenticatedCalls > 0);
    if (mode === 'v3-lost') {
      assert.equal(paths.filter((p) => p.endsWith('/reconciliation-revoke')).length, 2);
      assert.ok(paths.filter((p) => p.endsWith('/reconciliation-control')).length >= 2);
    }
    assert.equal(grants, 1);
    assert.equal(paths.filter((p) => p.endsWith('/reconcile-launch')).length, 2);
    assert.equal(commits, mode === 'v3-lost' ? 0 : 1);
    abort.abort();
    await done;
    console.log(mode, 'OK');
  } else {
    const start = () =>
      client.start(current, {
        queueId,
        claimIdentity,
        executorId,
        profileId,
        attempt: 1,
        generation,
        expectedRev,
      });
    const lookup = async (op) =>
      fetch(url + '/tasks/' + encodeURIComponent(current.id) + '/' + op, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + daemon.key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          queueId,
          claimIdentity,
          executorId,
          profileId,
          attempt: 1,
          generation,
          expectedRev,
          project: task.project,
        }),
      });
    assert.equal((await lookup('start-receipt')).status, 404);
    const result = await start();
    assert.deepEqual(await (await lookup('start-receipt')).json(), result);
    assert.equal(result.task.status, 'doing');
    assert.deepEqual(await start(), result);
    const command = async (action, v, stale = false) => {
      const { worker } = await (
        await fetch(url + '/dev/worker', { headers: { authorization: 'Bearer ' + admin } })
      ).json();
      const r = await fetch(url + '/dev/worker/' + action, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + admin },
        body: JSON.stringify({
          commandId: randomUUID(),
          expectedStateVersion: v,
          expectedWorkerEpoch: worker.workerEpoch + Number(stale),
        }),
      });
      const data = await r.json();
      if (stale) {
        assert.equal(data.state, 'rejected');
        assert.equal(data.error, 'stale_epoch');
        return;
      }
      assert.equal(data.state, 'applied');
      assert.equal(data.result.workerEpoch, worker.workerEpoch);
      return data;
    };
    await command('pause', 1, true);
    assert.equal(control.version(), 1);
    beforeReply = async () => assert.equal((await command('pause', 1)).result.manualPaused, true);
    assert.equal((await lookup('start-receipt')).status, 409);
    assert.equal(beforeReply, null);
    await assert.rejects(start(), { statusCode: 409 });
    assert.equal((await command('resume', 2)).result.manualPaused, false);
    await publish();
    await start();
    abort.abort();
    await done;
    assert.equal((await lookup('start-receipt')).status, 409);
    assert.deepEqual(await (await lookup('inspect-start')).json(), {
      ...result,
      recoveryOnly: true,
    });
    await assert.rejects(start(), { statusCode: 409 });
    const request = {
      queueId,
      claimIdentity,
      executorId,
      profileId,
      attempt: 1,
      generation,
      expectedRev,
      project: task.project,
    };
    const terminal = createTaskServiceReconciliation({
      url,
      token: controller.key,
      ref: current.id,
      devId: task.id,
      request,
    });
    for (const key of [admin, daemon.key]) {
      assert.equal(
        (
          await fetch(url + '/tasks/reconciliation-capability', {
            headers: { authorization: 'Bearer ' + key },
          })
        ).status,
        403,
      );
    }
    assert.deepEqual((await terminal.inspectStart(current.id, task.id, request)).startReceipt, result.startReceipt);
    const intent = terminalIntent(result.startReceipt, await terminal.readFence(result.startReceipt));
    assert.equal((await terminal.deliver(intent)).state, 'conflict');
    locked = true;
    assert.equal((await terminal.deliver(intent)).state, 'conflict');
    assert.equal(dev.getTask(task.id).status, 'doing');
    verified = true;
    const settled = await terminal.deliver(intent);
    assert.equal(settled.state, 'committed');
    assert.equal(settled.receipt.status, 'todo');
    assert.deepEqual(await terminal.deliver(intent), settled);
    assert.equal(dev.getTask(task.id).rev, expectedRev + 2);
    assert(paths.every((p) => p.startsWith('/dev/tasks') || p === '/dev/worker/reconciliation-capability'));
    console.log('PASS', paths);
  }
} finally {
  abort.abort();
  child.kill();
  await once(child, 'exit');
  grpc.stop();
  pack.close();
  store.db.close();
  dev.close();
  rmSync(dir, { recursive: true, force: true });
}
