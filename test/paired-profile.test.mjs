import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';
import { startAdmission, validateAdmission } from '../ocw-server/lib/start-admission.mjs';
import { bootPairedProfileFixture, bootAuthorityFixture, bootTaskAuthorityFixture } from './authority-http-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { generateKeyPairSync, randomUUID, randomBytes, createHash, X509Certificate, sign } from 'node:crypto';
import {
  checkPairedPool,
  parsePairedProfile,
  loadPairedProfile,
  pairedExecutionPins,
} from '../pack-server/lib/paired-profile.mjs';
import { openPairedHttp, PAIRED_HEADER } from '../pack-server/lib/paired-http.mjs';
import { openDev } from '../pack-server/lib/dev.mjs';
import { openAuth } from '../ocw-server/lib/auth.mjs';
import { canonicalReceiptJson } from '../pack-server/lib/authority-consume-receipt.mjs';
import {
  sybilModel,
  sybilModel1017,
  sybilFreeDeadline,
  sybilRouteOpen,
} from '../pack-server/lib/engineering-scope.mjs';
import { admissionDigest } from '../pack-server/lib/task-admission.mjs';
const hash = (x) => createHash('sha256').update(x).digest('hex');

pairedMatrix();
registerCase('main', false, null, true);
registerCase('main', false, null, true, true);
registerCase('main', false, null, true, true, sybilModel);
registerCase('main', false, null, true, true, sybilModel1017);
registerCase('main', false, null, true, true, false, true);
registerCase('main', false, null, true, true, false, false, true);
export function pairedMatrix(driver) {
  for (const [selectedExecutor, cancel] of [
    ['main', false],
    ['freellmapi', false],
    ['main', true],
    ['freellmapi', true],
  ])
    registerCase(selectedExecutor, cancel, driver);
}
function registerCase(
  selectedExecutor,
  cancel,
  driver,
  dual = false,
  engineering = false,
  sybil = false,
  noStart = false,
  stopEngineering = false,
) {
  test(
    (stopEngineering
      ? 'Engineering: no-effect stopped return todo '
      : noStart
        ? 'Engineering: permanent never-admitted fence '
        : sybil
          ? 'Engineering: NVIDIA + Sybil free ' + sybil.slice(-4) + ', два проекта '
          : engineering
            ? 'Engineering: два проекта + подписанный Git effect '
            : dual
              ? 'Общий Pack NVIDIA '
              : driver
                ? 'Worker ABI '
                : 'Парный профиль ') +
      selectedExecutor +
      (cancel ? ' — отмена до подтверждения' : ' — проверка транспорта с имитацией ролей'),
    {
      skip:
        sybil && Date.now() >= sybilFreeDeadline - 60000
          ? 'Free admission window closed; expiry invariant tested separately'
          : false,
    },
    async (t) => {
      const dir = fs.mkdtempSync(join(tmpdir(), 'paired-profile-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const ca = join(dir, 'tls.crt'),
        key = join(dir, 'tls.key');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=fixture-only',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
          '-keyout',
          key,
          '-out',
          ca,
        ],
        { stdio: 'ignore' },
      );
      fs.chmodSync(key, 0o600);
      const roleKeys = Object.fromEntries(
        ['controller', 'operator', 'processWitness', 'effectAuthority'].map((name) => [
          name,
          generateKeyPairSync('ed25519'),
        ]),
      );
      const secrets = {
        admission: 'tfca_' + randomBytes(32).toString('base64url'),
        controller: 'tfcp_' + randomBytes(32).toString('base64url'),
        operator: 'tfcp_' + randomBytes(32).toString('base64url'),
      };
      const roles = {};
      let uid = process.getuid() + 100;
      for (const name of ['admission', 'controller', 'operator', 'processWitness', 'effectAuthority'])
        roles[name] = {
          id:
            (name === 'processWitness' ? 'process-witness' : name === 'effectAuthority' ? 'effect-authority' : name) +
            ':fixture',
          uid: ++uid,
          ...(secrets[name] ? { tokenSha256: hash(secrets[name]) } : {}),
          ...(roleKeys[name] ? { publicKey: roleKeys[name].publicKey.export({ type: 'spki', format: 'pem' }) } : {}),
        };
      const admissionFile = join(dir, 'admission.json');
      fs.writeFileSync(
        admissionFile,
        JSON.stringify({
          id: roles.admission.id,
          role: 'worker',
          project: 'fixture-docs',
          tokenSha256: roles.admission.tokenSha256,
        }),
        { mode: 0o600 },
      );
      const config = {
        schema: 1,
        protocol: 'signed-pair-v1',
        packUid: process.getuid(),
        scope: {
          taskId: 1,
          stateVersion: 5,
          request: {
            queueId: randomUUID(),
            generation: 1,
            attempt: 1,
            project: 'fixture-docs',
            expectedRev: 1,
            claimIdentity: randomUUID(),
            executorId: selectedExecutor,
            profileId: 'bounded-docs-review-v1',
            branch: 'feat/fixture',
            invocation: randomUUID(),
            note: 'Проверить документацию',
          },
        },
        policy: { commit: 'a'.repeat(40), artifact: null, criterion: 'Проверить правку' },
        roles,
        admissionFile,
        bridge: {
          origin: 'https://127.0.0.1:1',
          serverSpkiSha256: hash(
            new X509Certificate(fs.readFileSync(ca)).publicKey.export({ type: 'spki', format: 'der' }),
          ),
          caFile: ca,
          clientCertFile: ca,
          clientKeyFile: key,
          authorityId: 'fixture',
          admissionId: 'a'.repeat(32),
          rootScopeHash: 'b'.repeat(64),
          boot: randomUUID(),
          runnerUid: ++uid,
        },
      };
      const git = (repo, args) =>
        execFileSync('git', ['-C', repo, ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      const repos = {};
      function engineeringConfig(c, id) {
        const r = c.scope.request;
        r.profileId = 'bounded-engineering-v1';
        r.branch = `ocw/${r.project}/${id}-${r.generation}-${r.attempt}-${r.invocation.slice(0, 12)}`;
        const repo = join(dir, 'git-' + id);
        fs.mkdirSync(repo);
        git(repo, ['init', '-b', 'main']);
        fs.writeFileSync(join(repo, 'example.mjs'), 'export const value = 1;\n');
        git(repo, ['add', 'example.mjs']);
        git(repo, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base']);
        const sourceCommit = git(repo, ['rev-parse', 'HEAD']);
        const descriptor = {
          schema: 1,
          profileId: r.profileId,
          taskRef: 'tfc:pack/pack:' + id,
          project: r.project,
          repository: 'fixture/' + r.project,
          sourceCommit,
          destinationRef: 'refs/heads/' + r.branch,
          executorId: r.executorId,
          queueId: r.queueId,
          generation: r.generation,
          attempt: r.attempt,
          expectedRev: r.expectedRev,
          claimIdentity: r.claimIdentity,
          invocation: r.invocation,
          files: ['example.mjs'],
          ...(sybil &&
            id === 2 && {
              providerRoute: {
                provider: 'sybil',
                model: sybil,
                transport: 'opencode',
                freeUntil: sybilFreeDeadline,
              },
            }),
        };
        r.engineeringScope = {
          sourceCommit,
          repository: descriptor.repository,
          destinationRef: descriptor.destinationRef,
          scopeSha256: hash(canonicalReceiptJson(descriptor)),
          ...(descriptor.providerRoute && { providerRoute: descriptor.providerRoute }),
        };
        c.policy.commit = sourceCommit;
        repos[id] = repo;
      }
      if (engineering) engineeringConfig(config, 1);
      const file = join(dir, 'profile.json'),
        faultFile = join(dir, 'fault.json'),
        signersFile = join(dir, 'signers.json');
      const save = (value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
      save(config);
      fs.writeFileSync(faultFile, '{}');
      fs.writeFileSync(
        signersFile,
        JSON.stringify({
          controller: roleKeys.controller.privateKey.export({ type: 'pkcs8', format: 'pem' }),
          observer: roleKeys.processWitness.privateKey.export({ type: 'pkcs8', format: 'pem' }),
        }),
        { mode: 0o600 },
      );
      assert.equal(loadPairedProfile({}), null);
      for (const change of [
        (c) => (c.policy.artifact = 'b'.repeat(64)),
        (c) => delete c.roles.effectAuthority,
        (c) => (c.roles.operator.uid = c.roles.controller.uid),
        (c) => (c.roles.operator.publicKey = c.roles.controller.publicKey),
        (c) =>
          (c.roles.operator.publicKey = roleKeys.operator.privateKey.export({
            type: 'pkcs8',
            format: 'pem',
          })),
        (c) => (c.scope.request.note = ''),
        (c) => (c.bridge.origin = 'http://127.0.0.1:1'),
      ]) {
        const broken = structuredClone(config);
        change(broken);
        save(broken);
        assert.throws(() => parsePairedProfile(file));
      }
      save(config);
      const listen = async (file, config) => {
        const bridge = fork(
          new URL('./paired-role-bridge-fixture.mjs', import.meta.url),
          [file, signersFile, faultFile],
          {
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            execArgv: [],
          },
        );
        t.after(async () => {
          if (bridge.exitCode === null) {
            const exit = once(bridge, 'exit');
            bridge.kill();
            await exit;
          }
        });
        bridge.stderr.resume();
        const [{ port }] = await once(bridge, 'message', { signal: AbortSignal.timeout(10000) });
        config.bridge.origin = 'https://127.0.0.1:' + port;
        fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      };
      await listen(file, config);
      const peerFile = dual ? join(dir, 'peer.json') : null,
        peer = structuredClone(config);
      if (dual) {
        peer.scope.taskId = 2;
        Object.assign(peer.scope.request, {
          executorId: 'freellmapi',
          queueId: randomUUID(),
          claimIdentity: randomUUID(),
          invocation: randomUUID(),
        });
        if (engineering) {
          peer.scope.request.project = 'fixture-other';
          peer.admissionFile = join(dir, 'admission-peer.json');
          fs.writeFileSync(
            peer.admissionFile,
            JSON.stringify({
              id: roles.admission.id,
              role: 'worker',
              project: peer.scope.request.project,
              tokenSha256: roles.admission.tokenSha256,
            }),
            { mode: 0o600 },
          );
          engineeringConfig(peer, 2);
        }
        Object.assign(peer.bridge, {
          admissionId: 'c'.repeat(32),
          rootScopeHash: 'd'.repeat(64),
          runnerUid: ++uid,
        });
        fs.writeFileSync(peerFile, JSON.stringify(peer), { mode: 0o600 });
        await listen(peerFile, peer);
      }
      const loaded = loadPairedProfile({ TASK_PAIRED_PROFILE_FILE: file });
      assert.equal(loaded.options.ordinaryLaunchControl, true);
      assert.ok(Object.isFrozen(loaded.policy));
      for (const fault of [
        { notReady: true },
        { wrongTarget: true },
        { badPins: true },
        { oldHandshake: true },
        { redirect: true },
      ]) {
        fs.writeFileSync(faultFile, JSON.stringify(fault));
        assert.throws(() => loadPairedProfile({ TASK_PAIRED_PROFILE_FILE: file }));
      }
      fs.writeFileSync(faultFile, '{}');
      const badPin = structuredClone(config);
      badPin.bridge.serverSpkiSha256 = 'f'.repeat(64);
      save(badPin);
      assert.throws(() => loadPairedProfile({ TASK_PAIRED_PROFILE_FILE: file }));
      save(config);
      for (const env of [
        { PACK_OCW_LEGACY_MODE: 'legacy' },
        { PACK_OCW_LEGACY_MODE: 'rollback' },
        { PACK_OCW_ROLLBACK_KEY_ID: 'legacy' },
        { DEV_RECONCILIATION_SCOPE_FILE: 'conflict' },
        { OCW_PROXY_BASE: 'https://example.invalid' },
        { TASK_ADMISSION_KEY_ID: 'foreign' },
      ])
        assert.throws(() => loadPairedProfile({ TASK_PAIRED_PROFILE_FILE: file, ...env }));
      const start = {
        schema: 1,
        state: 'current',
        devId: 1,
        project: config.scope.request.project,
        queueId: config.scope.request.queueId,
        generation: 1,
        attempt: 1,
        claimIdentity: config.scope.request.claimIdentity,
        holder: 'ocworker',
        committedRev: 2,
      };
      const binding = Object.freeze({
        phase: 'start',
        principal: roles.controller.id,
        start: Object.freeze(start),
        invocation: config.scope.request.invocation,
        admissionDigest: admissionDigest(1, config.scope.request, {
          exclusive: true,
          pairOwner: loaded.pairOwner,
        }),
        stateVersion: 5,
      });
      const pins = pairedExecutionPins(file);
      assert.equal(pins.digest, binding.admissionDigest);
      assert.deepEqual(pins.pairScope, loaded.pairScope);
      assert.equal(pins.roles.controller, roles.controller.uid);
      assert.doesNotMatch(JSON.stringify(pins), /PRIVATE KEY|tokenSha256|clientKeyFile/);
      const message = JSON.stringify([
        'ocw-admission-pair-v1',
        loaded.pairScope,
        'start',
        binding,
        Date.now(),
        randomUUID(),
      ]);
      assert.equal(loaded.options.attestAdmissionPair.read(message).controller.length, 64);
      assert.equal(loaded.options.verifyAdmissionExclusion(binding).binding, binding);
      const terminalBinding = Object.freeze({
        principal: roles.controller.id,
        start: binding.start,
        completionId: randomUUID(),
        fence: 'a'.repeat(64),
        admissionDigest: binding.admissionDigest,
        stateVersion: 5,
      });
      assert.throws(() => loaded.options.verifyAdmissionExclusion(terminalBinding));
      fs.writeFileSync(faultFile, JSON.stringify({ drained: true }));
      assert.equal(loaded.options.verifyAdmissionExclusion(terminalBinding), true);
      fs.writeFileSync(faultFile, '{}');

      for (const fault of [
        { noLane: true },
        { state: 'dispatch-unknown' },
        { state: 'dispatched' },
        { state: 'stop-intent' },
        { state: 'stop-acked' },
        { drained: true },
        { mode: 'hold' },
        { state: 'released' },
      ]) {
        fs.writeFileSync(faultFile, JSON.stringify(fault));
        const restarted = loadPairedProfile({ TASK_PAIRED_PROFILE_FILE: file });
        for (const phase of ['start', 'consume']) {
          const current = Object.freeze({ ...binding, phase });
          assert.throws(() => restarted.options.verifyAdmissionExclusion(current));
          assert.throws(() =>
            restarted.options.attestAdmissionPair.read(
              JSON.stringify(['ocw-admission-pair-v1', loaded.pairScope, phase, current, Date.now(), randomUUID()]),
            ),
          );
        }
        if (fault.drained) assert.equal(restarted.options.verifyAdmissionExclusion(terminalBinding), true);
        else assert.throws(() => restarted.options.verifyAdmissionExclusion(terminalBinding));
      }
      fs.writeFileSync(faultFile, '{}');
      const http = openPairedHttp(loaded),
        req = (url, name = 'controller', method = 'GET') => ({
          url,
          method,
          headers: { 'content-type': 'application/json' },
          headersDistinct: { [PAIRED_HEADER]: ['Bearer ' + secrets[name]] },
        });
      assert.equal(http.authorize(req('/task-paired/v1/worker/reconciliation-capability')).who.id, roles.controller.id);
      assert.throws(() => http.authorize(req('/task-paired/v1/tasks/1/reconcile-launch', 'operator', 'POST')), {
        status: 403,
      });
      assert.throws(() => http.authorize(req('/task-paired/v1/tasks/2/reconciliation-check', 'operator', 'POST')), {
        status: 404,
      });
      assert.throws(() => http.authorize(req('/task-paired/v1/tasks/%31/reconciliation-check', 'operator', 'POST')), {
        status: 404,
      });
      // Свежий startup без DATA_DIR/БД: существующий protocol schema создаётся обычным init.
      const freshDir = join(dir, 'fresh-entrypoint');
      assert.equal(fs.existsSync(freshDir), false);
      const authorityFile = join(dir, 'reader.json'),
        authorityTokenFile = join(dir, 'reader.token');
      const reader = 'tfcu_' + randomBytes(32).toString('base64url');
      fs.writeFileSync(authorityTokenFile, reader, { mode: 0o600 });
      fs.writeFileSync(
        authorityFile,
        JSON.stringify({
          id: 'authority:fixture',
          role: 'authority',
          project: config.scope.request.project,
          tokenSha256: hash(reader),
        }),
        { mode: 0o600 },
      );
      const peerAuthorityFile = engineering ? join(dir, 'reader-peer.json') : undefined;
      if (peerAuthorityFile)
        fs.writeFileSync(
          peerAuthorityFile,
          JSON.stringify({
            id: 'authority:fixture',
            role: 'authority',
            project: peer.scope.request.project,
            tokenSha256: hash(reader),
          }),
          { mode: 0o600 },
        );
      const fresh = await bootPairedProfileFixture(freshDir, file, authorityFile);
      try {
        const response = await fetch(fresh.origin + '/task-paired/v1/worker/reconciliation-capability', {
          headers: { [PAIRED_HEADER]: 'Bearer ' + secrets.controller },
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).reconciliation.version, 3);
      } finally {
        await fresh.stop();
      }
      fs.writeFileSync(faultFile, JSON.stringify({ notReady: true }));
      const off = await bootAuthorityFixture(join(dir, 'off-entrypoint'));
      try {
        assert.equal(
          (
            await fetch(off.origin + '/task-paired/v1/worker/reconciliation-capability', {
              headers: { [PAIRED_HEADER]: 'Bearer ' + secrets.controller },
            })
          ).status,
          404,
        );
        assert.equal(
          (
            await fetch(off.origin + '/dev/worker', {
              headers: { authorization: 'Bearer ' + secrets.controller },
            })
          ).status,
          403,
        );
      } finally {
        await off.stop();
      }
      fs.writeFileSync(faultFile, '{}');
      // Actual Pack HTTP с fixture bridge: нет separate-UID/genuine Root acceptance.
      const dataDir = join(dir, 'actual-pack');
      const seed = openDev(dataDir);
      const [, created] = await seed.route(
        'POST',
        ['tasks'],
        new URLSearchParams(),
        {
          title: 'fixture',
          project: config.scope.request.project,
          status: 'queued',
          checklist: [config.policy.criterion],
        },
        { id: 'fixture-admin', via: 'key', role: 'admin', name: 'Оператор' },
      );
      if (dual)
        await seed.route(
          'POST',
          ['tasks'],
          new URLSearchParams(),
          {
            title: 'Пара',
            project: peer.scope.request.project,
            status: 'queued',
            checklist: [peer.policy.criterion],
          },
          { id: 'fixture-admin', via: 'key', role: 'admin', name: 'Оператор' },
        );
      seed.close();
      const admin = { id: 'fixture-admin', via: 'key', role: 'admin', name: 'Оператор' };
      const manual = openDev(dataDir, { ...loaded.options, admissionPrincipal: roles.admission.id });
      try {
        const post = (parts, body) => manual.route('POST', parts, new URLSearchParams(), body, admin);
        const [, other] = await post(['tasks'], { title: 'Другая задача', project: 'fixture-docs' });
        await assert.rejects(async () => post(['tasks', '1', 'start'], {}), { status: 409 });
        assert.equal((await post(['tasks', String(other.task.id), 'start'], {}))[0], 200);
      } finally {
        manual.close();
      }
      assert.equal(created.task.id, 1);
      fs.writeFileSync(
        join(dataDir, 'keys.json'),
        JSON.stringify([
          { id: 'sender', role: 'worker', name: 'OCWorker', hash: hash('fixture-sender') },
          ...(engineering
            ? [{ id: 'test-admin', role: 'admin', name: 'FixtureAdmin', hash: hash('fixture-admin') }]
            : []),
        ]),
      );
      const { origin, stop } = await bootPairedProfileFixture(
        dataDir,
        file,
        authorityFile,
        peerFile,
        peerAuthorityFile,
      );
      t.after(stop);
      const legacyWrite = await fetch(origin + '/dev/worker', {
        method: 'PUT',
        headers: { authorization: 'Bearer fixture-sender', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(legacyWrite.status, 409);
      assert.equal((await legacyWrite.json()).code, 'OCW_LEGACY_CLOSED');
      const call = (path, name = 'controller', body, extra = {}) =>
        fetch(origin + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            [PAIRED_HEADER]: 'Bearer ' + secrets[name],
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...extra,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      const capability = await call('/task-paired/v1/worker/reconciliation-capability');
      assert.equal(capability.status, 200);
      assert.equal((await capability.json()).reconciliation.version, 3);
      const admissionTokenFile = join(dir, 'admission.token'),
        pairedTokenFile = join(dir, 'controller.token');
      for (const [path, value] of [
        [admissionTokenFile, secrets.admission],
        [pairedTokenFile, secrets.controller],
      ])
        fs.writeFileSync(path, value, { mode: 0o600 });
      const transport = {
        packBase: origin,
        packToken: 'invalid-default',
        pairedTokenFile,
        authorityTokenFile,
      };
      assert.throws(() => openTaskStoreTfc(transport));
      const taskStore = openTaskStoreTfc({ ...transport, admissionTokenFile });
      assert.equal((await taskStore.reconcile({ capability: true })).reconciliation.version, 3);
      const request = config.scope.request;
      const snapshotFor = (executorId) => {
        const provider = executorId === 'main' ? 'nvidia' : 'freellmapi',
          slot = executorId === 'main' ? 0 : 1;
        const current = { devId: 1, queueId: request.queueId };
        return {
          stateVersion: 5,
          publishedBy: 'worker',
          publishedAt: Date.now(),
          paused: false,
          instances: [
            {
              id: executorId,
              current,
              paused: false,
              provider,
              role: executorId === 'main' ? 'primary' : 'test',
              status: 'busy',
            },
          ],
          currentByExecutor: {
            [executorId]: {
              ...current,
              provider,
              executorId,
              project: request.project,
              executionProfileId: request.profileId,
              trackerRev: 1,
              queueGeneration: 1,
              status: 'running',
              attempt: { number: 1, branch: request.branch },
              attempts: 1,
            },
          },
          activeByProvider: {
            [provider]: {
              ...current,
              status: 'running',
              slot,
              provider,
              attempt: { number: 1, branch: request.branch },
            },
          },
        };
      };
      for (const executorId of engineering ? [] : ['main', 'freellmapi']) {
        const selected = { ...request, executorId },
          snapshot = snapshotFor(executorId);
        assert.equal(validateAdmission(snapshot, 'worker', selected).executorId, executorId);
        assert.throws(() => validateAdmission(snapshot, 'worker', { ...selected, note: '' }));
        assert.throws(() => validateAdmission({ ...snapshot, activeByProvider: {} }, 'worker', selected));
        for (const mutate of [
          (s) => (s.instances[0].status = 'offline'),
          (s) => (s.instances[0].role = 'other'),
          (s) => delete s.currentByExecutor[executorId].attempt,
          (s) => delete Object.values(s.activeByProvider)[0].attempt.branch,
        ]) {
          const invalid = structuredClone(snapshot);
          mutate(invalid);
          assert.throws(() => validateAdmission(invalid, 'worker', selected));
        }
        Object.values(snapshot.activeByProvider)[0].slot ^= 1;
        assert.throws(() => validateAdmission(snapshot, 'worker', selected));
      }
      const input = {
        taskStore,
        principal: 'launcher',
        workerId: 'worker',
        who: { role: 'worker', id: 'launcher' },
        ref: 'tfc:pack/pack:1',
        request,
        snapshot: snapshotFor(selectedExecutor),
      };
      await assert.rejects(
        startAdmission({
          ...input,
          taskStore: openTaskStoreTfc({ ...transport, admissionTokenFile, pairedTokenFile: undefined }),
        }),
      );
      if (dual) {
        const snapshot = input.snapshot,
          second = snapshotFor('freellmapi');
        const other = peer.scope.request;
        const identity = { queueId: other.queueId, devId: 2 };
        const route = { provider: 'nvidia', model: 'nvidia/fixture' };
        const secondaryRoute = sybil ? { provider: 'sybil', model: sybil, transport: 'opencode' } : route;
        Object.assign(second.instances[0], { provider: secondaryRoute.provider, current: identity });
        snapshot.instances.push(...second.instances);
        Object.assign(snapshot.currentByExecutor.main, route);
        snapshot.currentByExecutor.freellmapi = {
          ...second.currentByExecutor.freellmapi,
          ...identity,
          ...secondaryRoute,
          project: other.project,
          attempt: { number: 1, branch: other.branch },
        };
        snapshot.activeByExecutor = {
          main: { ...snapshot.activeByProvider.nvidia, ...route },
          freellmapi: {
            ...second.activeByProvider.freellmapi,
            ...identity,
            ...secondaryRoute,
            attempt: { number: 1, branch: other.branch },
          },
        };
        snapshot.activeByProvider = sybil
          ? { nvidia: snapshot.activeByExecutor.main, sybil: snapshot.activeByExecutor.freellmapi }
          : { nvidia: null };
        const pair = [input, { ...input, request: other, ref: 'tfc:pack/pack:2' }];
        if (engineering) {
          for (const x of pair) {
            for (const changed of [
              { project: 'other' },
              { expectedRev: 2 },
              { generation: 2 },
              { engineeringScope: { ...x.request.engineeringScope, scopeSha256: '0'.repeat(64) } },
            ])
              await assert.rejects(startAdmission({ ...x, request: { ...x.request, ...changed } }));
          }
        }
        if (sybil) {
          const secondInput = pair[1],
            r = secondInput.request,
            scope = r.engineeringScope;
          assert.equal(sybilRouteOpen(scope, sybilFreeDeadline - 1), true);
          assert.equal(sybilRouteOpen(scope, sybilFreeDeadline), false);
          const fresh = { ...snapshot, publishedAt: sybilFreeDeadline };
          assert.throws(() => validateAdmission(fresh, 'worker', r, sybilFreeDeadline));
          for (const bad of [
            { ...scope, providerRoute: { ...scope.providerRoute, provider: 'freellmapi' } },
            { ...scope, providerRoute: { ...scope.providerRoute, model: 'sybil/other' } },
            {
              ...scope,
              providerRoute: { ...scope.providerRoute, model: sybil === sybilModel ? sybilModel1017 : sybilModel },
            },
            { ...scope, providerRoute: { ...scope.providerRoute, transport: 'sdk' } },
            { ...scope, providerRoute: { ...scope.providerRoute, freeUntil: Date.now() - 1 } },
            { ...scope, providerRoute: { ...scope.providerRoute, freeUntil: sybilFreeDeadline + 1 } },
            { ...scope, providerRoute: undefined },
          ]) {
            await assert.rejects(startAdmission({ ...secondInput, request: { ...r, engineeringScope: bad } }));
            // Actual Pack entrypoint independently rejects a malformed or unpinned route.
            await assert.rejects(
              taskStore.admit(secondInput.ref, 2, {
                ...r,
                engineeringScope: bad,
                stateVersion: 5,
                expiresAt: Date.now() + 10000,
              }),
            );
          }
          await assert.rejects(startAdmission({ ...secondInput, who: { role: 'admin', id: 'launcher' } }));
          await assert.rejects(startAdmission({ ...secondInput, request: { ...r, executorId: 'main' } }));
          await assert.rejects(
            startAdmission({ ...secondInput, request: { ...r, profileId: 'bounded-docs-review-v1' } }),
          );
          for (const projection of ['currentByExecutor', 'activeByExecutor', 'activeByProvider']) {
            const wrong = structuredClone(snapshot),
              row = wrong[projection][projection === 'activeByProvider' ? 'sybil' : 'freellmapi'];
            row.transport = 'sdk';
            await assert.rejects(startAdmission({ ...secondInput, snapshot: wrong }));
          }
          // No alias, legacy profile or paid extension even if every active projection agrees.
          const wrong = structuredClone(snapshot);
          wrong.instances[1].provider = 'freellmapi';
          wrong.currentByExecutor.freellmapi.provider = 'freellmapi';
          wrong.currentByExecutor.freellmapi.model = 'freellmapi/ocworker-free';
          wrong.activeByExecutor.freellmapi = {
            ...wrong.activeByExecutor.freellmapi,
            provider: 'freellmapi',
            model: 'freellmapi/ocworker-free',
          };
          wrong.activeByProvider = {
            nvidia: wrong.activeByExecutor.main,
            freellmapi: wrong.activeByExecutor.freellmapi,
          };
          await assert.rejects(startAdmission({ ...secondInput, snapshot: wrong }));
        }
        if (noStart) {
          const x = pair[1],
            r = x.request,
            path = '/task-paired/v1/tasks/2/reconciliation-no-start',
            body = { claimIdentity: r.claimIdentity, invocation: r.invocation };
          await assert.rejects(taskStore.readAuthority(x.ref, 'never-admitted', r, r.invocation));
          assert.equal((await call(path, 'operator', body)).status, 403);
          assert.equal((await call(path, 'controller', { ...body, invocation: randomUUID() })).status, 403);
          const denied = await call(path, 'controller', { ...body, unknown: true });
          assert.equal(denied.status, 409);
          const fence = await taskStore.reconcile(
            { method: 'POST', ref: x.ref, action: 'reconciliation-no-start', suffix: '' },
            body,
          );
          assert.equal(fence.state, 'never-admitted');
          assert.deepEqual(
            await taskStore.reconcile(
              { method: 'POST', ref: x.ref, action: 'reconciliation-no-start', suffix: '' },
              body,
            ),
            fence,
          );
          const receipt = await taskStore.readAuthority(x.ref, 'never-admitted', r, r.invocation);
          assert.equal(receipt.kind, 'never-admitted');
          assert.equal(receipt.completionId, r.invocation);
          await assert.rejects(taskStore.readAuthority(x.ref, 'unused', r, r.invocation));
          await assert.rejects(startAdmission(x), { status: 409 });
          await assert.rejects(startAdmission({ ...x, consume: true }));
          await assert.rejects(
            taskStore.readAuthority(x.ref, 'never-admitted', { ...r, expectedRev: r.expectedRev + 1 }, r.invocation),
          );
          const other = await startAdmission(pair[0]);
          assert.equal(other.startReceipt.devId, 1);
          // Cannot fence after a real start admission, even before consume.
          assert.equal(
            (
              await call('/task-paired/v1/tasks/1/reconciliation-no-start', 'controller', {
                claimIdentity: pair[0].request.claimIdentity,
                invocation: pair[0].request.invocation,
              })
            ).status,
            409,
          );
          await stop();
          const restarted = await bootPairedProfileFixture(dataDir, file, authorityFile, peerFile, peerAuthorityFile);
          t.after(restarted.stop);
          const recovered = openTaskStoreTfc({ ...transport, packBase: restarted.origin, admissionTokenFile });
          assert.deepEqual(await recovered.readAuthority(x.ref, 'never-admitted', r, r.invocation), receipt);
          await assert.rejects(
            startAdmission({ ...x, taskStore: recovered, snapshot: { ...snapshot, publishedAt: Date.now() } }),
            { status: 409 },
          );
          return;
        }
        const starts = [];
        for (const consume of [false, true]) {
          const result = await Promise.all(pair.map((x) => startAdmission({ ...x, consume })));
          if (!consume) starts.push(...result.map((x) => x.startReceipt));
          assert.deepEqual(
            result.map((x) => x.startReceipt.devId),
            [1, 2],
          );
        }
        for (const x of pair)
          assert.deepEqual((await taskStore.readAuthority(x.ref, 'consumed', x.request)).verifiedRequest, x.request);
        if (stopEngineering) {
          const id = 1,
            r = pair[0].request,
            start = starts[0],
            path = '/task-paired/v1/tasks/1/',
            criterion = config.policy.criterion;
          const artifact = { sourceCommit: r.engineeringScope.sourceCommit, changes: [] },
            digest = hash(JSON.stringify(artifact));
          const completionId = randomUUID();
          const revoked = await call(path + 'reconciliation-revoke', 'controller', {
            claimIdentity: r.claimIdentity,
            queueId: r.queueId,
            attempt: r.attempt,
            generation: r.generation,
            baseRev: start.committedRev,
          });
          assert.equal(revoked.status, 200, await revoked.clone().text());
          assert.equal((await revoked.json()).control.state, 'stop-pending');
          const reportBody = {
            claimIdentity: r.claimIdentity,
            invocation: r.invocation,
            completionId,
            artifact: digest,
          };
          fs.writeFileSync(faultFile, '{}');
          assert.equal((await call(path + 'reconciliation-report', 'controller', reportBody)).status, 409);
          fs.writeFileSync(faultFile, JSON.stringify({ drained: true }));
          const report = await call(path + 'reconciliation-report', 'controller', reportBody);
          assert.equal(report.status, 200, await report.clone().text());
          const { reportId } = await report.json();
          const fence = (await (await call(path + 'reconciliation-fence?claimIdentity=' + r.claimIdentity)).json())
            .fence;
          const binding = { principal: roles.controller.id, start, completionId, fence, reportId };
          fs.writeFileSync(faultFile, '{}');
          const issuedAt = Date.now(),
            validUntil = issuedAt + 30000,
            outcome = 'failed';
          const remainder = { num: 1, criterion, reason: 'local-validation-failed' };
          const operatorScope = {
            protocol: 'ordinary-remainder-v1',
            engineeringScope: r.engineeringScope,
            binding,
            invocation: r.invocation,
            commit: artifact.sourceCommit,
            artifact: digest,
            outcome,
            remainder,
            issuedAt,
            validUntil,
          };
          const remainderSignature = sign(
            null,
            Buffer.from(
              JSON.stringify(['ordinary-operator-v1', roles.operator.id, roles.controller.id, r.branch, operatorScope]),
            ),
            roleKeys.operator.privateKey,
          ).toString('base64');
          const evidence = (role, fields) => {
            const payload = JSON.stringify({
              protocol: 'ocw-ordinary-v1',
              source: role,
              record: { binding, invocation: r.invocation, issuedAt, validUntil, outcome, ...fields },
            });
            return {
              source: role,
              claimIdentity: r.claimIdentity,
              payload,
              signature: sign(
                null,
                Buffer.from(payload),
                roleKeys[role === 'controller' ? 'controller' : 'effectAuthority'].privateKey,
              ).toString('base64'),
            };
          };
          const controller = evidence('controller', { released: true, exclusiveTerminal: true });
          const witness = evidence('witness', {
            noIrreversibleEffect: true,
            safeRemainder: true,
            acceptance: 'incomplete',
            requiredDelivery: 'none-pending',
            artifact,
            remainder,
            remainderSignature,
          });
          const bad = evidence('witness', {
            noIrreversibleEffect: true,
            safeRemainder: true,
            acceptance: 'incomplete',
            requiredDelivery: 'none-pending',
            artifact,
            remainder,
            remainderSignature: 'A'.repeat(88),
          });
          const first = await call(path + 'reconciliation-stop-evidence', 'controller', controller);
          assert.equal(first.status, 200, await first.clone().text());
          assert.equal((await first.json()).stop.state, 'evidence-pending');
          const getTask = () =>
            fetch(origin + '/dev/tasks/1?notes=1', { headers: { authorization: 'Bearer fixture-admin' } }).then((x) =>
              x.json(),
            );
          assert.equal((await getTask()).task.status, 'doing');
          assert.equal((await call(path + 'reconciliation-stop-evidence', 'controller', bad)).status, 409);
          // Independent Root has not confirmed cancelled/drained hold; atomic rollback.
          assert.equal((await call(path + 'reconciliation-stop-evidence', 'controller', witness)).status, 409);
          assert.equal((await getTask()).task.status, 'doing');
          fs.writeFileSync(faultFile, JSON.stringify({ drained: true }));
          const stopped = await call(path + 'reconciliation-stop-evidence', 'controller', witness);
          assert.equal(stopped.status, 200, await stopped.clone().text());
          const ack = await stopped.json();
          assert.equal(ack.stop.state, 'stopped');
          const returned = await getTask();
          assert.equal(returned.task.status, 'todo');
          assert.equal(returned.task.assignee ?? null, null);
          assert.equal(returned.task.queuedAt, null);
          assert.equal(returned.task.rev, start.committedRev + 1);
          assert.equal(returned.task.queueGeneration, start.generation);
          assert.equal(returned.notes.filter((n) => n.text === 'doing → todo').length, 1);
          const closure = await taskStore.readAuthority(pair[0].ref, 'stopped', r, completionId);
          assert.equal(closure.kind, 'stopped');
          await assert.rejects(taskStore.readAuthority(pair[0].ref, 'terminal', r, completionId));
          const replay = await call(path + 'reconciliation-stop-evidence', 'controller', witness);
          assert.deepEqual(await replay.json(), ack);
          assert.equal((await getTask()).task.rev, start.committedRev + 1);
          assert.equal((await getTask()).task.queuedAt, null);
          await stop();
          const restarted = await bootPairedProfileFixture(dataDir, file, authorityFile, peerFile, peerAuthorityFile);
          t.after(restarted.stop);
          const recovered = openTaskStoreTfc({ ...transport, packBase: restarted.origin, admissionTokenFile });
          assert.deepEqual(await recovered.readAuthority(pair[0].ref, 'stopped', r, completionId), closure);
          const afterRestart = await fetch(restarted.origin + '/dev/tasks/1', { headers: { authorization: 'Bearer fixture-admin' } });
          assert.equal(afterRestart.status, 200);
          assert.equal((await afterRestart.json()).task.queuedAt, null);
          return;
        }
        if (engineering) {
          for (const x of pair) {
            await assert.rejects(startAdmission({ ...x, consume: true }), { status: 409 });
            await assert.rejects(
              taskStore.readAuthority(x.ref, 'consumed', {
                ...x.request,
                engineeringScope: { ...x.request.engineeringScope, scopeSha256: '0'.repeat(64) },
              }),
            );
          }
          // Direct OCW HTTP ingress forwards only scoped exact controller operations to
          // the independent actual Pack mTLS profile, not a generic dev/admin route.
          const directDir = join(dir, 'direct-lifecycle-ocw');
          const auth = openAuth(directDir),
            directController = await auth.add('Lifecycle controller', 'site', 'fixture'),
            directLauncher = await auth.add('Lifecycle launcher', 'worker', 'fixture'),
            ordinarySite = await auth.add('Ordinary site', 'site', 'fixture');
          const directAuthorityFile = join(dir, 'direct-lifecycle-authority.json');
          fs.writeFileSync(
            directAuthorityFile,
            JSON.stringify({
              id: 'authority:direct-lifecycle',
              role: 'authority',
              project: config.scope.request.project,
              tokenSha256: hash('direct-fixture-only'),
            }),
            { mode: 0o600 },
          );
          const direct = await bootTaskAuthorityFixture(
            directDir,
            directAuthorityFile,
            origin,
            authorityTokenFile,
            'tfc',
            {
              OCW_PACK_TOKEN: 'fixture-sender',
              OCW_PACK_ADMISSION_TOKEN_FILE: admissionTokenFile,
              OCW_PACK_PAIRED_CONTROLLER_FILE: pairedTokenFile,
              OCW_ADMISSION_KEY_ID: directLauncher.id,
              OCW_RECONCILIATION_KEY_ID: directController.id,
              WORKER_GRPC_PORT: '0',
            },
          );
          t.after(direct.stop);
          const directCall = (ref, action, b, key = directController.key) =>
            fetch(direct.origin + '/tasks/' + encodeURIComponent(ref) + '/' + action, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
              body: JSON.stringify(b),
            });
          // Independent effect fixture reads a real private Git branch and exact diff. This is
          // not production GitHub or role-UID custody evidence.
          fs.writeFileSync(faultFile, JSON.stringify({ drained: true }));
          for (let i = 0; i < 2; i++) {
            const id = i + 1,
              r = pair[i].request,
              receipt = starts[i],
              repo = repos[id],
              path = '/task-paired/v1/tasks/' + id + '/';
            const criterion = config.policy.criterion,
              source = r.engineeringScope.sourceCommit;
            const before = execFileSync('git', ['-C', repo, 'show', source + ':example.mjs'], {
              encoding: 'utf8',
            });
            // Exercise a real >32 KiB engineering artifact through signed HTTP, store and independent readback.
            const content = 'export const value = ' + (id + 1) + ';\n/*' + 'x'.repeat(52 * 1024) + '*/\n';
            git(repo, ['switch', '-c', r.branch]);
            fs.writeFileSync(join(repo, 'example.mjs'), content);
            git(repo, ['add', 'example.mjs']);
            git(repo, [
              '-c',
              'user.name=fixture',
              '-c',
              'user.email=fixture@example.invalid',
              'commit',
              '-m',
              'candidate',
            ]);
            const resultCommit = git(repo, ['rev-parse', r.engineeringScope.destinationRef]);
            assert.equal(git(repo, ['rev-parse', resultCommit + '^']), source);
            assert.equal(git(repo, ['rev-parse', 'main']), source);
            assert.equal(git(repo, ['diff', '--name-only', source, resultCommit]), 'example.mjs');
            assert.equal(
              execFileSync('git', ['-C', repo, 'show', resultCommit + ':example.mjs'], { encoding: 'utf8' }),
              content,
            );
            const artifact = {
              sourceCommit: source,
              changes: [{ file: 'example.mjs', before: hash(before), after: hash(content), content }],
            };
            const digest = hash(JSON.stringify(artifact));
            const effect = {
              kind: 'git-branch-created-v1',
              repository: r.engineeringScope.repository,
              destinationRef: r.engineeringScope.destinationRef,
              sourceCommit: source,
              resultCommit,
              artifactSha256: digest,
              scopeSha256: r.engineeringScope.scopeSha256,
            };
            const completionId = randomUUID();
            let reportId;
            if (i === 0) {
              const reportBody = {
                claimIdentity: r.claimIdentity,
                invocation: r.invocation,
                completionId,
                artifact: digest,
              };
              fs.writeFileSync(faultFile, '{}');
              assert.equal((await call(path + 'reconciliation-report', 'controller', reportBody)).status, 409);
              const failedReport = await fetch(origin + '/dev/tasks/' + id + '?notes=1', {
                headers: { authorization: 'Bearer fixture-admin' },
              });
              assert.equal((await failedReport.json()).notes.filter((n) => n.kind === 'report').length, 0);
              fs.writeFileSync(faultFile, JSON.stringify({ drained: true }));
              assert.equal((await call(path + 'reconciliation-report', 'operator', reportBody)).status, 403);
              assert.equal(
                (
                  await call(path + 'reconciliation-report', 'controller', {
                    ...reportBody,
                    artifact: 'arbitrary note',
                  })
                ).status,
                409,
              );
              assert.equal(
                (await directCall(pair[i].ref, 'reconciliation-report', reportBody, ordinarySite.key)).status,
                403,
              );
              const directReport = await directCall(pair[i].ref, 'reconciliation-report', reportBody);
              assert.equal(directReport.status, 200, await directReport.clone().text());
              const report = await directReport.json();
              assert.deepEqual(report, {
                schema: 1,
                taskId: id,
                ...reportBody,
                reportId: report.reportId,
                recordedAt: report.recordedAt,
                replayed: false,
              });
              assert.ok(Number.isSafeInteger(report.reportId) && report.reportId > 0);
              reportId = report.reportId;
              const replay = await taskStore.reconcile(
                { method: 'POST', ref: pair[i].ref, action: 'reconciliation-report', suffix: '' },
                reportBody,
              );
              assert.deepEqual(replay, { ...report, replayed: true });
              assert.equal(
                (
                  await call(path + 'reconciliation-report', 'controller', {
                    ...reportBody,
                    completionId: randomUUID(),
                  })
                ).status,
                409,
              );
              assert.equal(
                (await call(path + 'reconciliation-report', 'controller', { ...reportBody, artifact: '0'.repeat(64) }))
                  .status,
                409,
              );
            } else {
              const report = await fetch(origin + '/dev/tasks/' + id + '/notes', {
                method: 'POST',
                headers: { authorization: 'Bearer fixture-admin', 'content-type': 'application/json' },
                body: JSON.stringify({ kind: 'report', text: 'ordinary-review.json sha256 ' + digest }),
              });
              assert.equal(report.status, 201, await report.clone().text());
              reportId = (await report.json()).notes.find((n) => n.kind === 'report').id;
            }
            const issuedAt = Date.now();
            const scope = {
              protocol: 'ordinary-engineering-check-v1',
              receipt,
              invocation: r.invocation,
              reportId,
              commit: source,
              artifact: digest,
              num: 1,
              criterion,
              engineeringScope: r.engineeringScope,
              effect,
              issuedAt,
              validUntil: issuedAt + (i === 0 ? 90000 : 10000),
            };
            const ticket = (s, key = roleKeys.effectAuthority.privateKey) => ({
              scope: s,
              signature: sign(null, Buffer.from(JSON.stringify(s)), key).toString('base64'),
              operatorSignature: sign(
                null,
                Buffer.from(
                  JSON.stringify(['ordinary-operator-v1', roles.operator.id, roles.controller.id, r.branch, s]),
                ),
                roleKeys.operator.privateKey,
              ).toString('base64'),
            });
            const badTickets = [
              ticket({ ...scope, effect: { ...effect, destinationRef: 'refs/heads/main' } }),
              ticket({ ...scope, engineeringScope: { ...scope.engineeringScope, scopeSha256: '0'.repeat(64) } }),
              ticket(scope, roleKeys.controller.privateKey),
              ticket({ ...scope, validUntil: scope.issuedAt + 90001 }),
              { ...ticket(scope), operatorSignature: 'A'.repeat(88) },
            ];
            if (i === 0) {
              for (const bad of badTickets)
                assert.equal((await call(path + 'reconciliation-check-signed', 'controller', bad)).status, 409);
              assert.equal((await call(path + 'reconciliation-check-signed', 'operator', ticket(scope))).status, 403);
              assert.equal((await call(path + 'reconciliation-check', 'controller', ticket(scope))).status, 403);
              assert.equal(
                (await directCall(pair[i].ref, 'reconciliation-check-signed', ticket(scope), ordinarySite.key)).status,
                403,
              );
              const directApproved = await directCall(pair[i].ref, 'reconciliation-check-signed', ticket(scope));
              assert.equal(directApproved.status, 200, await directApproved.clone().text());
              const approved = await directApproved.json();
              assert.deepEqual(approved, { applied: { done: [] } });
              assert.deepEqual(
                await taskStore.reconcile(
                  { method: 'POST', ref: pair[i].ref, action: 'reconciliation-check-signed', suffix: '' },
                  ticket(scope),
                ),
                approved,
              );
              assert.equal(
                (
                  await call(
                    path + 'reconciliation-check-signed',
                    'controller',
                    ticket({ ...scope, artifact: '0'.repeat(64) }),
                  )
                ).status,
                409,
              );
            } else {
              for (const bad of badTickets)
                assert.equal((await call(path + 'reconciliation-check', 'operator', bad)).status, 409);
              assert.equal((await call(path + 'reconciliation-check', 'controller', ticket(scope))).status, 403);
              const approved = await call(path + 'reconciliation-check', 'operator', ticket(scope));
              assert.equal(approved.status, 200, await approved.clone().text());
              assert.equal((await call(path + 'reconciliation-check', 'operator', ticket(scope))).status, 409);
            }
            const acceptedCheck = { ...scope };
            delete acceptedCheck.issuedAt;
            delete acceptedCheck.validUntil;
            const result = await call(path + 'reconciliation-fence?claimIdentity=' + r.claimIdentity);
            assert.equal(result.status, 200, await result.clone().text());
            const { fence } = await result.json();
            const binding = { principal: roles.controller.id, start: receipt, completionId, fence, reportId };
            const envelope = (role, data) => {
              const payload = JSON.stringify({
                protocol: 'ocw-ordinary-v1',
                source: role,
                record: {
                  binding,
                  invocation: r.invocation,
                  outcome: 'success',
                  issuedAt: Date.now(),
                  validUntil: Date.now() + 30000,
                  ...data,
                },
              });
              return {
                claimIdentity: r.claimIdentity,
                source: role,
                payload,
                signature: sign(
                  null,
                  Buffer.from(payload),
                  roleKeys[role === 'controller' ? 'controller' : 'effectAuthority'].privateKey,
                ).toString('base64'),
              };
            };
            const controller = envelope('controller', { released: true, exclusiveTerminal: true });
            const witness = {
              acceptance: 'verified',
              requiredDelivery: 'verified',
              noIrreversibleEffect: false,
              acceptedCheck,
              artifact,
              effect,
            };
            assert.equal(
              (await call(path + 'reconciliation-evidence', 'controller', envelope('controller', { released: true, exclusiveTerminal: true, padding: 'x'.repeat(17000) }))).status,
              409,
            );
            assert.equal((await call(path + 'reconciliation-evidence', 'controller', controller)).status, 200);
            for (const bad of [
              { ...witness, effect: undefined },
              { ...witness, effect: { ...effect, resultCommit: source } },
              { ...witness, noIrreversibleEffect: true },
            ]) {
              assert.equal(
                (await call(path + 'reconciliation-evidence', 'controller', envelope('witness', bad))).status,
                409,
              );
            }
            const pub = await call(path + 'reconciliation-evidence', 'controller', envelope('witness', witness));
            assert.equal(pub.status, 200, await pub.clone().text());
            assert.equal((await pub.json()).proof.kind, 'accepted');
            const intent = {
              claimIdentity: r.claimIdentity,
              baseRev: receipt.committedRev,
              attempt: r.attempt,
              generation: r.generation,
              queueId: r.queueId,
              completionId,
              fence,
            };
            if (i === 0)
              assert.equal(
                (await call(path + 'reconciliation-arm', 'controller', { ...intent, completionId: randomUUID() }))
                  .status,
                409,
              );
            const armed = await call(path + 'reconciliation-arm', 'controller', intent);
            assert.equal(armed.status, 200, await armed.clone().text());
            let done, repeat;
            if (i===0) {
              const {fence: _f,completionId:_c,...claim}=intent;
              const revoked=await call(path+'reconciliation-revoke','controller',claim);
              assert.equal(revoked.status,200,await revoked.clone().text());
              assert.equal((await revoked.json()).control.state,'stop-pending');
              assert.equal((await call(path+'reconcile-attempt-ordered','controller',intent)).status,409);
              const issuedAt=Date.now(),fresh={schema:1,kind:'engineering-accepted-recovery-v1',binding,
                invocation:r.invocation,artifactSha256:digest,effect,issuedAt,validUntil:issuedAt+90000};
              const recovery=(scope)=>({...intent,scope,
                operatorSignature:sign(null,Buffer.from(canonicalReceiptJson(scope)),roleKeys.operator.privateKey).toString('base64'),
                effectSignature:sign(null,Buffer.from(canonicalReceiptJson(scope)),roleKeys.effectAuthority.privateKey).toString('base64')});
              for(const bad of [{...recovery(fresh),effectSignature:'A'.repeat(88)},
                recovery({...fresh,effect:{...effect,destinationRef:'refs/heads/main'}}),
                recovery({...fresh,validUntil:issuedAt+90001}),
                recovery({...fresh,binding:{...binding,reportId:reportId+1}})])
                assert.equal((await call(path+'reconciliation-accepted-recovery','controller',bad)).status,409);
              assert.equal((await call(path+'reconciliation-accepted-recovery','operator',recovery(fresh))).status,403);
              assert.equal((await directCall(pair[i].ref,'reconciliation-accepted-recovery',recovery(fresh),ordinarySite.key)).status,403);
              done=await directCall(pair[i].ref,'reconciliation-accepted-recovery',recovery(fresh));
              assert.equal(done.status,200,await done.clone().text());
              repeat=await call(path+'reconciliation-accepted-recovery','controller',recovery(fresh));
            } else {
              done=await call(path + 'reconcile-attempt-ordered', 'controller', intent);
              repeat=await call(path + 'reconcile-attempt-ordered', 'controller', intent);
            }
            assert.equal(done.status, 200, await done.clone().text());
            const terminal = await done.json();
            assert.equal(terminal.receipt.status, 'review');
            assert.deepEqual(await repeat.json(), terminal);
            const closure = await taskStore.readAuthority(pair[i].ref, 'terminal', r, completionId);
            assert.equal(closure.kind, 'terminal');
            assert.deepEqual(await taskStore.readAuthority(pair[i].ref, 'terminal', r, completionId), closure);
          }
        }
        return;
      }
      if (driver) {
        const restart = async () => {
          await stop();
          const again = await bootPairedProfileFixture(dataDir, file, authorityFile);
          t.after(again.stop);
          return openTaskStoreTfc({ ...transport, packBase: again.origin, admissionTokenFile });
        };
        return driver({ dir, input, cancel, restart, startAdmission });
      }
      const admitted = await startAdmission(input);
      if (cancel) {
        const readUnused = (store) => store.readAuthority(input.ref, 'unused', request, request.invocation);
        await assert.rejects(readUnused(taskStore));
        const { fence } = await taskStore.reconcile({
          method: 'GET',
          ref: input.ref,
          action: 'reconciliation-fence',
          suffix: '?claimIdentity=' + request.claimIdentity,
        });
        assert.match(fence, /^[a-f0-9]{64}$/);
        await assert.rejects(
          taskStore.reconcile(
            { method: 'POST', ref: input.ref, action: 'reconciliation-arm', suffix: '' },
            {
              claimIdentity: request.claimIdentity,
              baseRev: 2,
              attempt: 1,
              generation: 1,
              queueId: request.queueId,
              fence,
              completionId: randomUUID(),
            },
          ),
          { status: 409 },
        );
        const revoke = await taskStore.reconcile(
          { method: 'POST', ref: input.ref, action: 'reconciliation-revoke', suffix: '' },
          {
            claimIdentity: request.claimIdentity,
            baseRev: 2,
            attempt: 1,
            generation: 1,
            queueId: request.queueId,
          },
        );
        assert.equal(revoke.control.launch.state, 'unused');
        const proof = await readUnused(taskStore);
        assert.equal(proof.kind, 'unused');
        await assert.rejects(taskStore.readAuthority(input.ref, 'unused', request, randomUUID()));
        await assert.rejects(taskStore.readAuthority(input.ref, 'stopped', request, request.invocation));
        await assert.rejects(startAdmission({ ...input, consume: true }));
        await stop();
        const again = await bootPairedProfileFixture(dataDir, file, authorityFile);
        try {
          assert.deepEqual(
            await readUnused(openTaskStoreTfc({ ...transport, packBase: again.origin, admissionTokenFile })),
            proof,
          );
        } finally {
          await again.stop();
        }
        return;
      }
      const granted = await startAdmission({ ...input, consume: true });
      assert.deepEqual(granted.startReceipt, admitted.startReceipt);
      await assert.rejects(taskStore.readAuthority(input.ref, 'unused', request, request.invocation));
      const canonical = await taskStore.readAuthority(input.ref, 'consumed', request);
      assert.deepEqual(canonical.verifiedRequest, request);
      assert.equal(canonical.stateVersion, 5);
      await assert.rejects(taskStore.readAuthority(input.ref, 'consumed', { ...request, note: 'Подмена' }));
      await assert.rejects(startAdmission({ ...input, consume: true }), { status: 409 });
      const consume = {
        claimIdentity: request.claimIdentity,
        invocation: request.invocation,
        stateVersion: 5,
        expiresAt: Date.now() + 10000,
      };
      assert.equal((await call('/task-paired/v1/tasks/1/reconcile-launch', 'operator', consume)).status, 403);
      assert.equal(
        (
          await call('/task-paired/v1/worker/reconciliation-capability', 'controller', undefined, {
            'x-tfc-task-admission': 'Bearer ' + secrets.admission,
          })
        ).status,
        403,
      );
      assert.equal(
        (await fetch(origin + '/dev/worker', { headers: { authorization: 'Bearer ' + secrets.controller } })).status,
        403,
      );
      await stop();
      for (const fault of [{ state: 'dispatched' }, { drained: true }, { mode: 'hold' }, { state: 'released' }]) {
        fs.writeFileSync(faultFile, JSON.stringify(fault));
        const restarted = await bootPairedProfileFixture(dataDir, file, authorityFile);
        try {
          const recoveredStore = openTaskStoreTfc({
            ...transport,
            packBase: restarted.origin,
            admissionTokenFile,
          });
          assert.deepEqual(await recoveredStore.readAuthority(input.ref, 'consumed', request), canonical);
          const headers = {
            [PAIRED_HEADER]: 'Bearer ' + secrets.controller,
            'content-type': 'application/json',
          };
          assert.equal(
            (await fetch(restarted.origin + '/task-paired/v1/worker/reconciliation-capability', { headers })).status,
            200,
          );
          assert.equal(
            (
              await fetch(restarted.origin + '/task-paired/v1/tasks/1/reconcile-launch', {
                method: 'POST',
                headers,
                body: JSON.stringify(consume),
              })
            ).status,
            409,
          );
        } finally {
          await restarted.stop();
        }
      }
      fs.writeFileSync(faultFile, '{}');
      // Изменённый bridge config после bootstrap не подменяет закреплённый target CLI.
      const changed = structuredClone(config);
      changed.bridge.serverSpkiSha256 = 'f'.repeat(64);
      save(changed);
      assert.throws(() => loaded.options.verifyAdmissionExclusion(binding));
      save(config);
      const notReadyData = join(dir, 'not-ready-data');
      fs.writeFileSync(faultFile, JSON.stringify({ notReady: true }));
      const notReady = spawn(process.execPath, [new URL('../pack-server/server.mjs', import.meta.url).pathname], {
        env: {
          PATH: process.env.PATH,
          HOST: '127.0.0.1',
          PORT: '0',
          DATA_DIR: notReadyData,
          TASK_PAIRED_PROFILE_FILE: file,
          TASK_AUTHORITY_HTTP_FILE: authorityFile,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      notReady.stderr.resume();
      const [notReadyCode] = await once(notReady, 'exit');
      assert.notEqual(notReadyCode, 0);
      assert.equal(fs.existsSync(notReadyData), false);
      fs.writeFileSync(faultFile, '{}');
      const collisionData = join(dir, 'collision-data');
      fs.mkdirSync(collisionData);
      fs.writeFileSync(
        join(collisionData, 'keys.json'),
        JSON.stringify([{ id: 'other', role: 'worker', name: 'Обычный ключ', hash: roles.controller.tokenSha256 }]),
      );
      const collision = spawn(process.execPath, [new URL('../pack-server/server.mjs', import.meta.url).pathname], {
        env: {
          PATH: process.env.PATH,
          HOST: '127.0.0.1',
          PORT: '0',
          DATA_DIR: collisionData,
          TASK_PAIRED_PROFILE_FILE: file,
          TASK_AUTHORITY_HTTP_FILE: authorityFile,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      collision.stderr.resume();
      const [collisionCode] = await once(collision, 'exit');
      assert.notEqual(collisionCode, 0);
      assert.deepEqual(fs.readdirSync(collisionData), ['keys.json']);
      const data = join(dir, 'must-not-exist');
      const broken = structuredClone(config);
      delete broken.roles;
      save(broken);
      const child = spawn(process.execPath, [new URL('../pack-server/server.mjs', import.meta.url).pathname], {
        env: {
          PATH: process.env.PATH,
          HOST: '127.0.0.1',
          PORT: '0',
          DATA_DIR: data,
          TASK_PAIRED_PROFILE_FILE: file,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.resume();
      child.stderr.resume();
      const [code] = await once(child, 'exit');
      assert.notEqual(code, 0);
      assert.equal(fs.existsSync(data), false);
    },
  );
}
test('Две линии NVIDIA подтверждаются раздельно, конфликт проекций удерживает допуск', () => {
  const snapshot = {
    publishedAt: Date.now(),
    stateVersion: 3,
    publishedBy: 'worker',
    paused: false,
    instances: [],
    currentByExecutor: {},
    activeByProvider: { nvidia: null },
    activeByExecutor: {},
  };
  const requests = ['main', 'freellmapi'].map((executorId, slot) => {
    const queueId = randomUUID(),
      devId = slot + 1,
      branch = 'review' + slot,
      profileId = 'bounded-docs-review-v1';
    const active = {
      provider: 'nvidia',
      model: 'nvidia/fixture',
      devId,
      queueId,
      slot,
      status: 'running',
      attempt: { number: 1, branch },
    };
    snapshot.instances.push({
      id: executorId,
      current: { devId, queueId },
      provider: 'nvidia',
      paused: false,
      role: slot ? 'test' : 'primary',
      status: 'busy',
    });
    snapshot.activeByExecutor[executorId] = active;
    snapshot.currentByExecutor[executorId] = {
      ...active,
      executorId,
      project: 'fixture',
      executionProfileId: profileId,
      trackerRev: 3,
      queueGeneration: 1,
      attempts: 1,
    };
    return {
      executorId,
      profileId,
      project: 'fixture',
      queueId,
      branch,
      generation: 1,
      attempt: 1,
      expectedRev: 3,
      note: 'Проверить',
      invocation: randomUUID(),
    };
  });
  for (const r of requests) assert.equal(validateAdmission(snapshot, 'worker', r).executorId, r.executorId);
  for (const mutate of [
    (s) => (s.activeByExecutor.freellmapi.slot = 0),
    (s) => (s.activeByProvider.nvidia = s.activeByExecutor.main),
    (s) => (s.instances[1].provider = 'freellmapi'),
    (s) => (s.activeByExecutor.main.model = 'nvidia/other'),
    (s) => delete s.activeByExecutor.main,
  ]) {
    const wrong = structuredClone(snapshot);
    mutate(wrong);
    for (const r of requests) assert.throws(() => validateAdmission(wrong, 'worker', r));
  }
});
test('Два допуска требуют разные UID исполнителей и разные задания при единых ключах ролей', () => {
  const make = (i) => ({
    rolePinsSha256: 'pins',
    raw: {
      packUid: 100,
      scope: { taskId: i },
      admissionFile: 'same',
      bridge: {
        origin: 'https://bridge' + i,
        runnerUid: i,
        admissionId: 'id' + i,
        rootScopeHash: 'scope' + i,
        boot: 'boot',
      },
    },
    request: {
      claimIdentity: 'claim' + i,
      invocation: 'launch' + i,
      queueId: 'queue' + i,
      executorId: i === 1 ? 'main' : 'freellmapi',
      project: 'fixture',
    },
  });
  const a = make(1),
    b = make(2);
  assert.equal(checkPairedPool(a, b), b);
  for (const edit of [
    (x) => (x.raw.bridge.runnerUid = 1),
    (x) => (x.raw.bridge.origin = a.raw.bridge.origin),
    (x) => (x.request.executorId = 'main'),
    (x) => (x.raw.scope.taskId = 1),
    (x) => (x.rolePinsSha256 = 'other'),
    (x) => (x.request.claimIdentity = 'claim1'),
    (x) => (x.raw.bridge.boot = 'other'),
  ]) {
    const invalid = make(2);
    edit(invalid);
    assert.throws(() => checkPairedPool(a, invalid));
  }
});

test('Sybil free window expires without extending paid access', () => {
  const valid = {
    providerRoute: { provider: 'sybil', model: sybilModel, transport: 'opencode', freeUntil: sybilFreeDeadline },
  };
  assert.equal(sybilRouteOpen(valid, sybilFreeDeadline - 1), true);
  assert.equal(sybilRouteOpen(valid, sybilFreeDeadline), false);
  assert.equal(
    sybilRouteOpen(
      { ...valid, providerRoute: { ...valid.providerRoute, freeUntil: sybilFreeDeadline + 1 } },
      sybilFreeDeadline - 1,
    ),
    false,
  );
});

test('Sybil 1017 exact signed model admits; other allowlisted model is not a fallback', () => {
  const now = sybilFreeDeadline - 60000;
  const branch = 'ocw/fixture/1-1-1-abcdef12-345';
  const route = { provider: 'sybil', model: sybilModel1017, transport: 'opencode', freeUntil: sybilFreeDeadline };
  const request = {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'fixture',
    expectedRev: 3,
    executorId: 'freellmapi',
    profileId: 'bounded-engineering-v1',
    branch,
    note: 'fixture',
    invocation: randomUUID(),
    engineeringScope: { destinationRef: 'refs/heads/' + branch, providerRoute: route },
  };
  const identity = { devId: 1, queueId: request.queueId };
  const run = {
    ...identity,
    provider: 'sybil',
    model: route.model,
    transport: 'opencode',
    slot: 1,
    status: 'running',
    attempt: { number: 1, branch },
  };
  const snapshot = {
    publishedAt: now,
    publishedBy: 'worker',
    paused: false,
    stateVersion: 1,
    instances: [
      { id: 'freellmapi', paused: false, status: 'busy', provider: 'sybil', role: 'test', current: identity },
    ],
    currentByExecutor: {
      freellmapi: {
        ...run,
        executorId: 'freellmapi',
        project: 'fixture',
        executionProfileId: request.profileId,
        trackerRev: 3,
        queueGeneration: 1,
        attempts: 1,
      },
    },
    activeByExecutor: { freellmapi: run },
    activeByProvider: { sybil: run },
  };
  assert.equal(sybilRouteOpen(request.engineeringScope, now), true);
  assert.equal(validateAdmission(snapshot, 'worker', request, now).model, sybilModel1017);
  const mismatch = {
    ...request,
    engineeringScope: { ...request.engineeringScope, providerRoute: { ...route, model: sybilModel } },
  };
  assert.throws(() => validateAdmission(snapshot, 'worker', mismatch, now));
  const other = structuredClone(snapshot);
  other.currentByExecutor.freellmapi.model = sybilModel;
  other.activeByExecutor.freellmapi.model = sybilModel;
  other.activeByProvider.sybil.model = sybilModel;
  assert.throws(() => validateAdmission(other, 'worker', request, now));
  assert.equal(validateAdmission(other, 'worker', mismatch, now).model, sybilModel);
  assert.throws(() =>
    validateAdmission({ ...snapshot, publishedAt: sybilFreeDeadline }, 'worker', request, sybilFreeDeadline),
  );
});
