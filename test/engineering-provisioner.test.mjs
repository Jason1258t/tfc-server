import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, fork, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';
import { openDev } from '../pack-server/lib/dev.mjs';
import { canonicalReceiptJson } from '../pack-server/lib/authority-consume-receipt.mjs';
import { openEngineeringProvisioner } from '../pack-server/lib/engineering-provisioner.mjs';
const hash = (x) => createHash('sha256').update(canonicalReceiptJson(x)).digest('hex');
const h = (x) => createHash('sha256').update(x).digest('hex');
const pem = (k) => k.publicKey.export({ format: 'pem', type: 'spki' });
const admin = { id: 'fixture-admin', role: 'admin', via: 'key', name: 'admin' };
for (const schema of [1, 2]) test(`signed dynamic engineering registration CAS v${schema} (real canonical SQLite)`, async (t) => {
  const freeDeadline = Date.parse('2026-12-31T10:00:00Z');
  const httpMode = process.platform === 'linux' && process.getuid() === 0 && Date.now() < freeDeadline - 600000;
  const dir = fs.realpathSync(fs.mkdtempSync(join(httpMode ? '/run' : tmpdir(), 'engineering-provisioner-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed = openDev(dir);
  const projects = ['fixture-a', 'fixture-b', 'fixture-c'];
  const tasks = [];
  for (const project of projects) {
    const [, result] = await seed.route(
      'POST',
      ['tasks'],
      new URLSearchParams(),
      { title: 'fixture', project, status: 'queued', checklist: ['Verify'], ...(schema === 2 ? { body: 'Fixture body\nOCW profile: work' } : {}) },
      admin,
    );
    tasks.push(result.task);
  }
  seed.close();
  const keys = generateKeyPairSync('ed25519'),
    token = 'tfcv_' + randomBytes(32).toString('base64url');
  const secrets = {
    admission: 'tfca_' + randomBytes(32).toString('base64url'),
    controller: 'tfcp_' + randomBytes(32).toString('base64url'),
    operator: 'tfcp_' + randomBytes(32).toString('base64url'),
    authority: 'tfcu_' + randomBytes(32).toString('base64url'),
  };
  const roleKeys = Object.fromEntries(
    ['controller', 'operator', 'processWitness', 'effectAuthority'].map((k) => [k, generateKeyPairSync('ed25519')]),
  );
  const roles = Object.fromEntries(
    ['admission', 'controller', 'operator', 'processWitness', 'effectAuthority'].map((name, i) => [
      name,
      {
        id:
          (name === 'processWitness' ? 'process-witness' : name === 'effectAuthority' ? 'effect-authority' : name) +
          ':fixture',
        uid: 100 + i,
        ...(['admission', 'controller', 'operator'].includes(name) && { tokenSha256: h(secrets[name]) }),
        ...(name !== 'admission' && { publicKey: pem(roleKeys[name]) }),
      },
    ]),
  );
  const routeA = {
    executorId: 'main',
    modelId: 'nvidia-a',
    gatewayId: 'nvidia-api',
    model: 'nvidia/fixture',
    networkProfile: 'tunnel',
    freeUntil: Date.parse('2026-12-31T10:00:00Z'),
  };
  const routeB = {
    executorId: 'freellmapi',
    modelId: 'sybil-a',
    gatewayId: 'sybil-api',
    model: 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017',
    networkProfile: 'tunnel',
    freeUntil: routeA.freeUntil,
  };
  const projectPolicy = {
    schema,
    revision: 1,
    registrySha256: 'a'.repeat(64),
    projects: projects.map((id) => ({
      id,
      repository: 'fixture/' + id,
      sourceRef: 'refs/heads/main',
      allowedFiles: schema === 2 ? ['src/a.mjs','src/b.mjs'] : ['src/a.mjs'],
      checks: [...(schema === 2 ? [{ id: 'other', tests: ['test/b.mjs'], expectedNames: ['other'] }] : []), { id: 'unit', tests: ['test/a.mjs'], expectedNames: ['works'] }],
      routes: [routeA, routeB].map(({ executorId, modelId, networkProfile }) => ({
        executorId,
        modelId,
        networkProfile,
      })),
      leaseMs: 300000,
      ...(schema === 2 ? { profiles:[{ id:'work', files:['src/a.mjs'], checkIds:['unit'], routes:[routeA,routeB].map(({executorId,modelId,networkProfile})=>({executorId,modelId,networkProfile})) }] } : {}),
    })),
  };
  const cert = join(dir, 'cert.pem'),
    tlsKey = join(dir, 'key.pem');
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
      tlsKey,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  fs.chmodSync(tlsKey, 0o600);
  const pin = h(new X509Certificate(fs.readFileSync(cert)).publicKey.export({ type: 'spki', format: 'der' }));
  const bridges = ['main', 'freellmapi'].map((executorId, i) => ({
    executorId,
    origin: 'https://127.0.0.1:' + String(8893 + i),
    serverSpkiSha256: pin,
    caFile: cert,
    clientCertFile: cert,
    clientKeyFile: tlsKey,
    authorityId: 'root',
  }));
  const policy = {
    schema: 1,
    provisioner: { id: 'provisioner:fixture', tokenSha256: h(token), publicKey: pem(keys) },
    projectPolicy,
    profilesDir: join(dir, 'profiles'),
    roles,
    authority: {
      id: 'authority:fixture',
      tokenSha256: h(secrets.authority),
      files: Object.fromEntries(projects.map((p) => [p, join(dir, p + '.json')])),
    },
    bridges,
    routeBindings: [routeA, routeB],
  };
  fs.mkdirSync(policy.profilesDir, { mode: 0o700 });
  const clock = { now: Math.min(Date.now(), freeDeadline - 600000) },
    active = [];
  let readiness = false;
  const db = new DatabaseSync(join(dir, 'dev.db'));
  t.after(() => db.close());
  for (const [project, file] of Object.entries(policy.authority.files))
    fs.writeFileSync(
      file,
      JSON.stringify({
        id: policy.authority.id,
        project,
        role: 'authority',
        tokenSha256: policy.authority.tokenSha256,
      }),
      { mode: 0o600 },
    );
  const open = () =>
    openEngineeringProvisioner(db, policy, {
      now: () => clock.now,
      activateProfile(p) {
        if (!readiness) throw Error('not ready');
        active.push(p.filename);
      },
    });
  let provisioner;
  function mint(task, route) {
    const queueId = randomUUID(),
      claimIdentity = randomUUID(),
      invocation = randomUUID(),
      admissionId = randomBytes(16).toString('hex');
    const project = projectPolicy.projects.find((x) => x.id === task.project);
    const providerRoute =
      route.executorId === 'freellmapi'
        ? { provider: 'sybil', model: route.model, transport: 'opencode', freeUntil: route.freeUntil }
        : undefined;
    const input = {
      key: hash([queueId, task.id, task.queueGeneration, 1]),
      version: projectPolicy.revision,
      policySha256: hash(projectPolicy),
      registrySha256: projectPolicy.registrySha256,
      taskRef: 'tfc:pack/pack:' + task.id,
      queueId,
      devId: task.id,
      generation: task.queueGeneration,
      attempt: 1,
      project: task.project,
      expectedRev: task.rev,
      queuedAt: task.queuedAt,
      assignmentRevision: 0,
      repository: project.repository,
      sourceCommit: 'c'.repeat(40),
      files: ['src/a.mjs'],
      checks: schema === 2 ? project.checks.filter((c)=>c.id === 'unit') : project.checks,
      ...(schema === 2 ? {taskProfile:'work',criterionSha256:h('Verify'),taskCardSha256:hash({body:task.body,checklist:[{id:'0',text:'Verify',done:false,order:0}]})}: {}),
      executorId: route.executorId,
      gatewayId: route.gatewayId,
      modelId: route.modelId,
      model: route.model,
      networkProfile: route.networkProfile,
      ...(providerRoute && { providerRoute }),
      expiresAt: clock.now + 120000,
    };
    const branch = 'ocw/' + input.project + '/' + [input.devId, input.generation, 1, invocation.slice(0, 12)].join('-');
    const request = {
      queueId,
      generation: input.generation,
      attempt: 1,
      project: input.project,
      expectedRev: input.expectedRev,
      claimIdentity,
      executorId: input.executorId,
      profileId: 'bounded-engineering-v1',
      invocation,
      note: 'Root project policy ' + input.version,
      branch,
    };
    const descriptor = {
      schema: 1,
      profileId: request.profileId,
      taskRef: input.taskRef,
      project: input.project,
      repository: input.repository,
      sourceCommit: input.sourceCommit,
      destinationRef: 'refs/heads/' + branch,
      executorId: input.executorId,
      queueId,
      generation: input.generation,
      attempt: 1,
      expectedRev: input.expectedRev,
      claimIdentity,
      invocation,
      files: input.files,
      ...(providerRoute && { providerRoute }),
    };
    request.engineeringScope = {
      sourceCommit: input.sourceCommit,
      repository: input.repository,
      destinationRef: descriptor.destinationRef,
      scopeSha256: hash(descriptor),
      ...(providerRoute && { providerRoute }),
    };
    const candidate = {
      schema: 1,
      input,
      admission: {
        id: admissionId,
        project: input.project,
        devId: input.devId,
        generation: input.generation,
        attempt: 1,
        version: 1,
        expiresAt: input.expiresAt,
      },
      request,
      profile: {
        profile: 'bounded-engineering-v1',
        route: null,
        dataPolicy: 'public-source-and-card',
        requiredTools: ['read', 'edit'],
        devId: input.devId,
        generation: input.generation,
        expectedRev: input.expectedRev,
        repository: input.repository,
        sourceCommit: input.sourceCommit,
        files: input.files,
        ...(providerRoute && { providerRoute }),
      },
    };
    const native = {
      rootScopeHash: h(admissionId),
      boot: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      runnerUid: 400 + task.id,
      stateVersion: 1,
    };
    return { candidate, native };
  }
  const signed = (v) => ({
    ...v,
    signature: sign(null, Buffer.from(canonicalReceiptJson(v)), keys.privateKey).toString('base64'),
  });
  const reg = (x) => signed({ schema: 1, ...x });
  const a = mint(tasks[0], routeA),
    b = mint(tasks[1], routeB),
    conflict = mint(tasks[2], routeA);
  if (httpMode) {
    // Genuine local mTLS protocol fixture, no real provider or remote task.
    const buildBridge = async (x, route) => {
      const peer = join(dir, 'native-' + x.candidate.admission.id);
      fs.mkdirSync(peer);
      const admissionFile = join(peer, 'admission.json');
      fs.writeFileSync(
        admissionFile,
        JSON.stringify({
          id: roles.admission.id,
          role: 'worker',
          project: x.candidate.input.project,
          tokenSha256: roles.admission.tokenSha256,
        }),
        { mode: 0o600 },
      );
      const { executorId, ...bridge } = bridges.find((x) => x.executorId === route.executorId);
      const { stateVersion, ...native } = x.native;
      const raw = {
        schema: 1,
        protocol: 'signed-pair-v1',
        packUid: process.getuid(),
        scope: { taskId: x.candidate.input.devId, stateVersion, request: x.candidate.request },
        policy: { commit: x.candidate.input.sourceCommit, artifact: null, criterion: 'Verify' },
        roles,
        admissionFile,
        bridge: { ...bridge, ...native, admissionId: x.candidate.admission.id },
      };
      const file = join(peer, 'profile.json'),
        signers = join(peer, 'signers.json'),
        fault = join(peer, 'fault.json');
      fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
      fs.writeFileSync(
        signers,
        JSON.stringify({
          controller: roleKeys.controller.privateKey.export({ type: 'pkcs8', format: 'pem' }),
          observer: roleKeys.processWitness.privateKey.export({ type: 'pkcs8', format: 'pem' }),
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(fault, '{}');
      const p = fork(new URL('./paired-role-bridge-fixture.mjs', import.meta.url), [file, signers, fault], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execArgv: [],
      });
      p.stderr.resume();
      t.after(async () => {
        if (p.exitCode === null) {
          const exit = once(p, 'exit');
          p.kill();
          await exit;
        }
      });
      const [{ port }] = await once(p, 'message', { signal: AbortSignal.timeout(10000) });
      bridges.find((x) => x.executorId === route.executorId).origin = 'https://127.0.0.1:' + port;
    };
    await buildBridge(a, routeA);
    await buildBridge(b, routeB);
  }
  provisioner = open();
  assert.equal(
    provisioner.authorize({
      url: '/task-provisioner/v1/register',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      headersDistinct: { 'x-ocw-provisioner': ['Bearer ' + token] },
    }),
    'register',
  );
  assert.throws(
    () =>
      provisioner.authorize({ url: '/task-provisioner/v1/register', method: 'POST', headers: {}, headersDistinct: {} }),
    { status: 401 },
  );
  assert.throws(() => provisioner.stage({ ...reg(a), signature: 'bad' }), { status: 403 });
  for (const mutate of [
    (x) => (x.candidate.input.repository = 'other/repo'),
    (x) => x.candidate.input.expectedRev++,
    (x) => (x.candidate.input.model = 'nvidia/other'),
    (x) => (x.candidate.input.files = ['src/private.mjs']),
  ]) {
    const x = structuredClone(a);
    mutate(x);
    assert.throws(() => provisioner.stage(reg(x)), { status: 409 });
  }
  if (schema === 2) {
    for (const mutate of [
      (x) => x.candidate.input.taskProfile = 'unknown',
      (x) => x.candidate.input.criterionSha256 = 'f'.repeat(64),
      (x) => x.candidate.input.taskCardSha256 = 'f'.repeat(64),
      (x) => x.candidate.input.checks = projectPolicy.projects[0].checks,
      (x) => x.candidate.input.files = ['src/b.mjs'],
    ]) {
      const x = structuredClone(a);
      mutate(x);
      assert.throws(() => provisioner.stage(reg(x)), { status: 409 });
    }
    db.prepare('update tasks set body=? where id=?').run('Fixture body\nOCW profile: work\nOCW profile: unknown', tasks[0].id);
    assert.throws(() => provisioner.stage(reg(a)), { status: 409 });
    db.prepare('update tasks set body=? where id=?').run(tasks[0].body, tasks[0].id);
  }
  const receipt = provisioner.stage(reg(a));
  assert.equal(receipt.state, 'registered');
  const pins = provisioner.pins({ schema: 1, admissionId: a.candidate.admission.id });
  assert.equal(pins.profileSha256, receipt.profileSha256);
  assert.deepEqual(pins.pins.request, a.candidate.request);
  assert.equal(pins.pins.target.rootScopeHash, a.native.rootScopeHash);
  assert.equal(provisioner.stage(reg(a)).replayed, true);
  assert.throws(() => provisioner.stage(reg(conflict)), { status: 409 });
  assert.equal(provisioner.stage(reg(b)).state, 'registered');
  assert.throws(
    () => db.prepare("update tasks set status='doing' where id=?").run(tasks[0].id),
    /OCW_REGISTRATION_HELD/,
  );
  const activation = signed({
    schema: 1,
    admissionId: a.candidate.admission.id,
    profileSha256: receipt.profileSha256,
    readinessSha256: 'e'.repeat(64),
  });
  assert.throws(() => provisioner.assertReady(tasks[0].id, a.candidate.request.claimIdentity));
  assert.throws(() => provisioner.activate(activation));
  assert.equal(provisioner.read({ schema: 1, admissionId: a.candidate.admission.id }).state, 'registered');
  readiness = true;
  assert.equal(provisioner.activate(activation).state, 'ready');
  assert.equal(provisioner.assertReady(tasks[0].id, a.candidate.request.claimIdentity).state, 'ready');
  assert.equal(provisioner.activate(activation).replayed, true);
  assert.throws(() =>
    provisioner.activate(
      signed({
        ...Object.fromEntries(Object.entries(activation).filter(([k]) => k !== 'signature')),
        readinessSha256: 'f'.repeat(64),
      }),
    ),
  );
  assert.equal(active.length, 1);
  // Restart, expiry, no forged release: explicit held reservation remains; no inference.
  clock.now += 121000;
  provisioner = open();
  assert.throws(() => provisioner.assertReady(tasks[0].id, a.candidate.request.claimIdentity));
  assert.equal(provisioner.activeRows().length, 2);
  assert.equal(provisioner.read({ schema: 1, admissionId: a.candidate.admission.id }).state, 'ready');
  assert.equal(
    provisioner.profileForRow(provisioner.activeByTask(tasks[0].id)).request.claimIdentity,
    a.candidate.request.claimIdentity,
  );
  assert.throws(() =>
    provisioner.release(
      signed({
        schema: 1,
        admissionId: a.candidate.admission.id,
        kind: 'never-admitted',
        completionId: a.candidate.request.invocation,
        receiptSha256: '0'.repeat(64),
        physicalReleaseSha256: '1'.repeat(64),
      }),
    ),
  );
  assert.equal(provisioner.activeRows().length, 2);
  assert.throws(() => db.exec('delete from engineering_registration'), /OCW_REGISTRATION_IMMUTABLE/);
  if (httpMode) {
    const policyFile = join(dir, 'policy.json');
    fs.writeFileSync(policyFile, JSON.stringify(policy), { mode: 0o444 });
    const p = spawn(process.execPath, [new URL('../pack-server/server.mjs', import.meta.url).pathname], {
      env: {
        PATH: process.env.PATH,
        HOST: '127.0.0.1',
        PORT: '0',
        DATA_DIR: dir,
        ENGINEERING_PROVISIONER_POLICY_FILE: policyFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    p.stderr.on('data', (v) => (logs += v));
    p.stdout.on('data', (v) => (logs += v));
    t.after(async () => {
      if (p.exitCode === null) {
        const exit = once(p, 'exit');
        p.kill();
        await exit;
      }
    });
    let port;
    for (let i = 0; i < 100 && !port && p.exitCode === null; i++) {
      await new Promise((r) => setTimeout(r, 50));
      port = /Сервер сборки: http:\/\/127\.0\.0\.1:(\d+)/.exec(logs)?.[1];
    }
    assert.ok(port, logs);
    const call = async (path, header, token, body) => {
      const res = await fetch('http://127.0.0.1:' + port + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { [header]: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, value: await res.json() };
    };
    const provisioning = (action, body) => call('/task-provisioner/v1/' + action, 'x-ocw-provisioner', token, body);
    assert.equal((await provisioning('stage', reg(b))).value.replayed, true);
    const bPins = (await provisioning('pins', { schema: 1, admissionId: b.candidate.admission.id })).value;
    assert.deepEqual(bPins.pins.request, b.candidate.request);
    const activeB = await provisioning(
      'activate',
      signed({
        schema: 1,
        admissionId: b.candidate.admission.id,
        profileSha256: bPins.profileSha256,
        readinessSha256: 'c'.repeat(64),
      }),
    );
    assert.equal(activeB.status, 200, JSON.stringify(activeB) + logs);
    assert.equal(activeB.value.state, 'ready');
    const capability = await call(
      '/task-paired/v1/worker/reconciliation-capability',
      'x-tfc-paired-authority',
      secrets.controller,
    );
    assert.equal(capability.status, 200, JSON.stringify(capability) + logs);
    const primary = a.candidate.request;
    const startPath = '/task-admission/v1/tasks/' + a.candidate.input.devId + '/start-admitted';
    const startBody = { ...primary, stateVersion: a.native.stateVersion, expiresAt: Date.now() + 12000 };
    const startCall = (body) => call(startPath, 'x-tfc-task-admission', secrets.admission, body);
    assert.equal((await startCall({ ...startBody, project: b.candidate.request.project })).status, 403);
    const started = await startCall(startBody);
    assert.equal(started.status, 200, JSON.stringify(started) + logs);
    assert.equal(started.value.startReceipt.claimIdentity, primary.claimIdentity);
    assert.deepEqual((await startCall(startBody)).value.startReceipt, started.value.startReceipt);
    const consumeBody = {
      claimIdentity: primary.claimIdentity,
      invocation: primary.invocation,
      stateVersion: a.native.stateVersion,
      expiresAt: Date.now() + 12000,
    };
    const consumePath = '/task-paired/v1/tasks/' + a.candidate.input.devId + '/reconcile-launch';
    const consumed = await call(consumePath, 'x-tfc-paired-authority', secrets.controller, consumeBody);
    assert.equal(consumed.status, 200, JSON.stringify(consumed) + logs);
    const consumedProof = await call(
      '/task-authority/v1/tasks/' + a.candidate.input.devId + '/verified-consume-receipt',
      'x-tfc-task-authority',
      secrets.authority,
      { schema: 1, request: primary },
    );
    assert.equal(consumedProof.status, 200, JSON.stringify(consumedProof) + logs);
    assert.deepEqual(consumedProof.value.verifiedRequest, primary);
    const r = b.candidate.request;
    const fenced = await call(
      '/task-paired/v1/tasks/' + b.candidate.input.devId + '/reconciliation-no-start',
      'x-tfc-paired-authority',
      secrets.controller,
      { claimIdentity: r.claimIdentity, invocation: r.invocation },
    );
    assert.equal(fenced.status, 200, JSON.stringify(fenced) + logs);
    const verified = await call(
      '/task-authority/v1/tasks/' + b.candidate.input.devId + '/verified-closure-receipt',
      'x-tfc-task-authority',
      secrets.authority,
      { schema: 1, kind: 'never-admitted', request: r, completionId: r.invocation },
    );
    assert.equal(verified.status, 200, JSON.stringify(verified));
    const release = signed({
      schema: 1,
      admissionId: b.candidate.admission.id,
      kind: 'never-admitted',
      completionId: r.invocation,
      receiptSha256: verified.value.closureReceiptSha256,
      physicalReleaseSha256: 'c'.repeat(64),
    });
    const released = await provisioning('release', release);
    assert.equal(released.status, 200, JSON.stringify(released) + logs);
    assert.equal(released.value.state, 'released');
    assert.equal((await provisioning('release', release)).value.replayed, true);
    // Previous scope survives immutable release; new disjoint task reserves same executor.
    clock.now = Date.now();
    const next = mint(tasks[2], routeB);
    assert.equal((await provisioning('stage', reg(next))).value.state, 'registered');
    assert.equal(
      (await provisioning('read', { schema: 1, admissionId: b.candidate.admission.id })).value.state,
      'released',
    );
  }
});
