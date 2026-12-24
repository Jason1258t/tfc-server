import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { validEngineeringScope, engineeringProfile } from './engineering-scope.mjs';
import { validateAuthorityRequest } from './verified-consume-receipt.mjs';
import { pinnedChecklist } from './ordinary-check-approval.mjs';
import { readAuthorityClosureReceipt } from './authority-closure-receipt.mjs';
import { readNeverAdmitted } from './ordinary-no-start-fence.mjs';
import { parsePairedProfile, pairedExecutionPins } from './paired-profile.mjs';
import { openOrdinaryLaunch } from './ordinary-launch.mjs';
import { openAuthorityHttp } from './authority-http.mjs';

export const PROVISIONER_HEADER = 'x-ocw-provisioner';
const deny = (status = 409) => {
  throw new HttpError(status, 'Engineering provisioning held');
};
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && isDeepStrictEqual(Object.keys(v).sort(), [...keys].sort());
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hex = (v, n = 64) => typeof v === 'string' && new RegExp('^[a-f0-9]{' + n + '}$').test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const slug = (v) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(v);
const sourcePath = (v) =>
  typeof v === 'string' &&
  v.length <= 160 &&
  /^(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/)*[a-zA-Z0-9][a-zA-Z0-9_.-]*\.mjs$/.test(v) &&
  !v.includes('..') &&
  !/(?:^|[/._-])(?:secret|credential|private|token|key|password|opencode)(?:[/._-]|$)/i.test(v);
const sorted = (v) => Array.isArray(v) && v.length && v.every((x, i) => !i || v[i - 1] < x);
const hash = (v) => createHash('sha256').update(canonicalReceiptJson(v)).digest('hex');
const unique = (v) => new Set(v).size === v.length;
const abs = (v) => typeof v === 'string' && path.isAbsolute(v) && path.resolve(v) === v;
const idRole = (v) => typeof v === 'string' && /^provisioner:[a-z0-9-]{1,48}$/.test(v);
function key(pem) {
  const k = createPublicKey(pem);
  if (k.asymmetricKeyType !== 'ed25519' || k.export({ format: 'pem', type: 'spki' }) !== pem) deny();
  return k;
}
function validateProjectPolicy(p) {
  if (
    !exact(p, ['schema', 'revision', 'registrySha256', 'projects']) ||
    ![1, 2].includes(p.schema) ||
    !pos(p.revision) ||
    !hex(p.registrySha256) ||
    !Array.isArray(p.projects) ||
    !p.projects.length ||
    p.projects.length > 128 ||
    !unique(p.projects.map((x) => x?.id))
  )
    deny();
  for (const x of p.projects) {
    if (
      !exact(x, ['id', 'repository', 'sourceRef', 'allowedFiles', 'checks', 'routes', 'leaseMs', ...(p.schema === 2 ? ['profiles'] : [])]) ||
      !slug(x.id) ||
      typeof x.repository !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(x.repository) ||
      x.repository.includes('..') ||
      x.sourceRef !== 'refs/heads/main' ||
      !sorted(x.allowedFiles) ||
      x.allowedFiles.length > 1024 ||
      !x.allowedFiles.every(sourcePath) ||
      !Array.isArray(x.checks) ||
      !x.checks.length ||
      x.checks.length > 16 ||
      !sorted(x.checks.map((c) => c?.id)) ||
      x.checks.some(
        (c) =>
          !exact(c, ['id', 'tests', 'expectedNames']) ||
          !slug(c.id) ||
          !sorted(c.tests) ||
          c.tests.length > 8 ||
          !c.tests.every(sourcePath) ||
          !sorted(c.expectedNames) ||
          c.expectedNames.length > 1000 ||
          c.expectedNames.some((n) => typeof n !== 'string' || n.length < 1 || n.length > 120 || /[\r\n\0]/.test(n)),
      ) ||
      x.checks.every((c) => ['syntax', 'node-syntax-only', 'syntax-only'].includes(c.id)) ||
      !Array.isArray(x.routes) ||
      !x.routes.length ||
      x.routes.length > 32 ||
      !unique(x.routes.map((r) => JSON.stringify([r?.executorId, r?.modelId]))) ||
      x.routes.some(
        (r) =>
          !exact(r, ['executorId', 'modelId', 'networkProfile']) ||
          !['main', 'freellmapi'].includes(r.executorId) ||
          !slug(r.modelId) ||
          !slug(r.networkProfile),
      ) ||
      !pos(x.leaseMs) ||
      x.leaseMs > 900000
    )
      deny();
    if (p.schema === 2 && (
      !Array.isArray(x.profiles) || !x.profiles.length || x.profiles.length > 128 ||
      !unique(x.profiles.map((profile) => profile?.id)) ||
      x.profiles.some((profile) =>
        !exact(profile, ['id', 'files', 'checkIds', 'routes']) || !slug(profile.id) ||
        !sorted(profile.files) || profile.files.length > 6 || !profile.files.every((f) => x.allowedFiles.includes(f)) ||
        !sorted(profile.checkIds) || !profile.checkIds.every((id) => x.checks.some((ch) => ch.id === id)) ||
        profile.checkIds.every((id) => ['syntax', 'node-syntax-only', 'syntax-only'].includes(id)) ||
        !Array.isArray(profile.routes) || !profile.routes.length ||
        !unique(profile.routes.map((r) => canonicalReceiptJson(r))) ||
        !profile.routes.every((r) => x.routes.some((approved) => isDeepStrictEqual(approved, r)))
      )
    )) deny();
  }
}
export function validateProvisionerPolicy(c) {
  if (
    !exact(c, [
      'schema',
      'provisioner',
      'projectPolicy',
      'profilesDir',
      'roles',
      'authority',
      'bridges',
      'routeBindings',
    ]) ||
    c.schema !== 1 ||
    !exact(c.provisioner, ['id', 'tokenSha256', 'publicKey']) ||
    !idRole(c.provisioner.id) ||
    !hex(c.provisioner.tokenSha256) ||
    !abs(c.profilesDir) ||
    !exact(c.roles, ['admission', 'controller', 'operator', 'processWitness', 'effectAuthority']) ||
    !exact(c.authority, ['id', 'tokenSha256', 'files']) ||
    !/^authority:[a-z0-9-]{1,48}$/.test(c.authority.id ?? '') ||
    !hex(c.authority.tokenSha256) ||
    !Array.isArray(c.bridges) ||
    !c.bridges.length ||
    c.bridges.length > 2 ||
    !unique(c.bridges.map((b) => b?.executorId)) ||
    !Array.isArray(c.routeBindings) ||
    !c.routeBindings.length ||
    c.routeBindings.length > 128
  )
    deny();
  key(c.provisioner.publicKey);
  validateProjectPolicy(c.projectPolicy);
  const roles = Object.entries(c.roles);
  for (const [name, r] of roles) {
    const http = ['admission', 'controller', 'operator'].includes(name);
    if (
      !exact(r, ['id', 'uid', ...(http ? ['tokenSha256'] : []), ...(name !== 'admission' ? ['publicKey'] : [])]) ||
      typeof r.id !== 'string' ||
      !new RegExp(
        '^' +
          (name === 'processWitness' ? 'process-witness' : name === 'effectAuthority' ? 'effect-authority' : name) +
          ':[a-z0-9-]{1,48}$',
      ).test(r.id) ||
      !pos(r.uid) ||
      (http && !hex(r.tokenSha256))
    )
      deny();
    if (name !== 'admission') key(r.publicKey);
  }
  if (
    !unique([c.provisioner.id, c.authority.id, ...roles.map(([, r]) => r.id)]) ||
    !unique(roles.map(([, r]) => r.uid)) ||
    !unique([
      c.provisioner.tokenSha256,
      c.authority.tokenSha256,
      ...roles.flatMap(([, r]) => (r.tokenSha256 ? [r.tokenSha256] : [])),
    ]) ||
    !unique([c.provisioner.publicKey, ...roles.flatMap(([, r]) => (r.publicKey ? [r.publicKey] : []))])
  )
    deny();
  const projects = c.projectPolicy.projects.map((p) => p.id);
  if (
    !c.authority.files ||
    Array.isArray(c.authority.files) ||
    typeof c.authority.files !== 'object' ||
    !projects.every((p) => Object.hasOwn(c.authority.files, p)) ||
    Object.keys(c.authority.files).length > 128 ||
    !Object.keys(c.authority.files).every(slug) ||
    !Object.values(c.authority.files).every(abs)
  )
    deny();
  for (const b of c.bridges) {
    if (
      !exact(b, [
        'executorId',
        'origin',
        'serverSpkiSha256',
        'caFile',
        'clientCertFile',
        'clientKeyFile',
        'authorityId',
      ]) ||
      !['main', 'freellmapi'].includes(b.executorId) ||
      !/^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(b.origin) ||
      !hex(b.serverSpkiSha256) ||
      ![b.caFile, b.clientCertFile, b.clientKeyFile].every(abs) ||
      !slug(b.authorityId)
    )
      deny();
  }
  if (!unique(c.bridges.map((b) => b.origin))) deny();
  for (const r of c.routeBindings) {
    if (
      !exact(r, ['executorId', 'modelId', 'gatewayId', 'model', 'networkProfile', 'freeUntil']) ||
      !c.bridges.some((b) => b.executorId === r.executorId) ||
      ![r.modelId, r.gatewayId, r.networkProfile].every(slug) ||
      !pos(r.freeUntil) ||
      typeof r.model !== 'string' ||
      (r.executorId === 'main'
        ? !/^nvidia\/[A-Za-z0-9][A-Za-z0-9_:./-]*$/.test(r.model)
        : !['sybil/deepseek-ai/DeepSeek-V4.1-Flash-1214', 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017'].includes(
            r.model,
          ) || r.freeUntil > Date.parse('2026-12-31T10:00:00Z'))
    )
      deny();
  }
  if (!unique(c.routeBindings.map((r) => JSON.stringify([r.executorId, r.modelId, r.networkProfile])))) deny();
  return structuredClone(c);
}
export function readProvisionerPolicy(file) {
  if (!abs(file)) deny();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== 0 ||
      (st.mode & 0o7777) !== 0o444 ||
      st.nlink !== 1 ||
      st.size > 262144 ||
      fs.realpathSync(file) !== file
    )
      deny();
    for (let d = path.dirname(file); ; d = path.dirname(d)) {
      const s = fs.lstatSync(d);
      if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) deny();
      if (d === '/') break;
    }
    return validateProvisionerPolicy(JSON.parse(fs.readFileSync(fd, 'utf8')));
  } finally {
    fs.closeSync(fd);
  }
}
function checkCandidate(c, policy, at) {
  if (!exact(c, ['schema', 'input', 'admission', 'request', 'profile']) || c.schema !== 1) deny();
  const i = c.input,
    a = c.admission,
    r = validateAuthorityRequest({ schema: 1, request: c.request }),
    p = c.profile;
  const has = Object.hasOwn(i ?? {}, 'providerRoute');
  const named = policy.projectPolicy.schema === 2;
  const fields = [
    'key',
    'version',
    'policySha256',
    'registrySha256',
    'taskRef',
    'queueId',
    'devId',
    'generation',
    'attempt',
    'project',
    'expectedRev',
    'queuedAt',
    'assignmentRevision',
    'repository',
    'sourceCommit',
    'files',
    'checks',
    'executorId',
    'gatewayId',
    'modelId',
    'model',
    'networkProfile',
    'expiresAt',
  ];
  if (
    !exact(i, [...fields, ...(has ? ['providerRoute'] : []), ...(named ? ['taskProfile', 'criterionSha256', 'taskCardSha256'] : [])]) ||
    (named && (!slug(i.taskProfile) || !hex(i.criterionSha256) || !hex(i.taskCardSha256))) ||
    !exact(a, ['id', 'project', 'devId', 'generation', 'attempt', 'version', 'expiresAt']) ||
    i.version !== policy.projectPolicy.revision ||
    i.policySha256 !== hash(policy.projectPolicy) ||
    i.registrySha256 !== policy.projectPolicy.registrySha256 ||
    !pos(i.devId) ||
    !uuid(i.queueId) ||
    !pos(i.generation) ||
    i.attempt !== 1 ||
    !pos(i.expectedRev) ||
    !pos(i.queuedAt) ||
    !Number.isSafeInteger(i.assignmentRevision) ||
    i.assignmentRevision < 0 ||
    !hex(i.sourceCommit, 40) ||
    i.taskRef !== 'tfc:pack/pack:' + i.devId ||
    i.key !== hash([i.queueId, i.devId, i.generation, i.attempt]) ||
    !hex(a.id, 32) ||
    a.version !== 1 ||
    !['project', 'devId', 'generation', 'attempt', 'expiresAt'].every((k) => a[k] === i[k]) ||
    !pos(i.expiresAt) ||
    i.expiresAt <= at ||
    !['queueId', 'generation', 'attempt', 'project', 'expectedRev', 'executorId'].every((k) => r[k] === i[k]) ||
    r.profileId !== engineeringProfile ||
    r.note !== 'Root project policy ' + i.version ||
    !validEngineeringScope(r.engineeringScope, r, i.devId) ||
    r.engineeringScope.repository !== i.repository ||
    r.engineeringScope.sourceCommit !== i.sourceCommit ||
    !isDeepStrictEqual(r.engineeringScope.providerRoute, i.providerRoute)
  )
    deny();
  const project = policy.projectPolicy.projects.find((x) => x.id === i.project);
  const selected = named ? project?.profiles.find((x) => x.id === i.taskProfile) : null;
  const checks = named ? project?.checks.filter((x) => selected?.checkIds.includes(x.id)) : project?.checks;
  const routes = named ? selected?.routes : project?.routes;
  const route = policy.routeBindings.find(
    (x) => x.executorId === i.executorId && x.modelId === i.modelId && x.networkProfile === i.networkProfile,
  );
  if (
    !project ||
    !route ||
    project.repository !== i.repository ||
    !sorted(i.files) ||
    i.files.length > 6 ||
    !i.files.every((f) => project.allowedFiles.includes(f)) ||
    (named && (!selected || !isDeepStrictEqual(i.files, selected.files))) ||
    !isDeepStrictEqual(i.checks, checks) ||
    !routes?.some(
      (x) => x.executorId === i.executorId && x.modelId === i.modelId && x.networkProfile === i.networkProfile,
    ) ||
    route.gatewayId !== i.gatewayId ||
    route.model !== i.model ||
    i.expiresAt > Math.min(at + project.leaseMs, route.freeUntil) ||
    (i.executorId === 'freellmapi'
      ? !has ||
        i.providerRoute.model !== route.model ||
        i.providerRoute.freeUntil > route.freeUntil ||
        i.expiresAt > i.providerRoute.freeUntil
      : has)
  )
    deny();
  const descriptor = {
    schema: 1,
    profileId: engineeringProfile,
    taskRef: i.taskRef,
    project: i.project,
    repository: i.repository,
    sourceCommit: i.sourceCommit,
    destinationRef: r.engineeringScope.destinationRef,
    executorId: i.executorId,
    queueId: i.queueId,
    generation: i.generation,
    attempt: i.attempt,
    expectedRev: i.expectedRev,
    claimIdentity: r.claimIdentity,
    invocation: r.invocation,
    files: i.files,
    ...(has && { providerRoute: i.providerRoute }),
  };
  if (
    hash(descriptor) !== r.engineeringScope.scopeSha256 ||
    !isDeepStrictEqual(p, {
      profile: engineeringProfile,
      route: null,
      dataPolicy: 'public-source-and-card',
      requiredTools: ['read', 'edit'],
      devId: i.devId,
      generation: i.generation,
      expectedRev: i.expectedRev,
      repository: i.repository,
      sourceCommit: i.sourceCommit,
      files: i.files,
      ...(has && { providerRoute: i.providerRoute }),
    })
  )
    deny();
  return { i, a, r };
}
const response = (row, replayed = false) => ({
  schema: 1,
  state: row.state,
  admissionId: row.admission_id,
  taskRef: row.task_ref,
  queueId: row.queue_id,
  generation: row.generation,
  attempt: row.attempt,
  executorId: row.executor_id,
  claimIdentity: row.claim,
  invocation: row.invocation,
  profileSha256: row.profile_sha,
  candidateSha256: row.candidate_sha,
  expiresAt: row.expires_at,
  replayed,
});
export function openEngineeringProvisioner(
  db,
  config,
  { now = Date.now, loadProfile = parsePairedProfile, activateProfile } = {},
) {
  const policy = validateProvisionerPolicy(config),
    pub = key(policy.provisioner.publicKey),
    policyHash = hash(policy);
  const tokenHash = Buffer.from(policy.provisioner.tokenSha256, 'hex');
  openOrdinaryLaunch(db, true);
  db.exec(`create table if not exists engineering_registration(
 admission_id text primary key, task_id integer not null, task_ref text not null, project text not null, queue_id text not null,
 generation integer not null, attempt integer not null, expected_rev integer not null, executor_id text not null,
 claim text not null unique, invocation text not null unique, root_scope text not null unique, runner_uid integer not null,
 profile_sha text not null, profile_path text not null, policy_sha text not null, candidate_sha text not null, candidate text not null, state_version integer not null,
 expires_at integer not null, state text not null check(state in ('registered','ready','released')), readiness_sha text, release_json text,
 registered_at integer not null, activated_at integer, released_at integer,
 unique(queue_id,generation,attempt),unique(task_id,generation,attempt));
 create unique index if not exists engineering_registration_task_active on engineering_registration(task_id) where state<>'released';
 create unique index if not exists engineering_registration_executor_active on engineering_registration(executor_id) where state<>'released';
 create unique index if not exists engineering_registration_uid_active on engineering_registration(runner_uid) where state<>'released';
 create trigger if not exists engineering_registration_identity_guard before update of admission_id,task_id,task_ref,project,queue_id,generation,attempt,expected_rev,executor_id,claim,invocation,root_scope,runner_uid,profile_sha,profile_path,policy_sha,candidate_sha,candidate,state_version,expires_at,registered_at on engineering_registration
 begin select raise(abort,'OCW_REGISTRATION_IMMUTABLE'); end;
 create trigger if not exists engineering_registration_no_reopen before update on engineering_registration when old.state='released' or not ((old.state='registered' and new.state in ('ready','released')) or (old.state='ready' and new.state='released'))
 begin select raise(abort,'OCW_REGISTRATION_IMMUTABLE'); end;
 create trigger if not exists engineering_registration_no_delete before delete on engineering_registration begin select raise(abort,'OCW_REGISTRATION_IMMUTABLE'); end;
 create table if not exists engineering_registration_start_marker(task_id integer primary key,claim text not null unique);
 create trigger if not exists engineering_registration_task_guard before update of status,project,queue_generation,branch,assignee,claim_id,claim_ttl,claim_expires_at,worker_may_take,queued_at,rev on tasks
 when exists(select 1 from engineering_registration r where r.task_id=old.id and r.state<>'released' and not (
   (r.state='ready' and old.status='queued' and new.status='doing' and old.rev=r.expected_rev and new.rev=old.rev+1 and new.project=r.project
    and new.queue_generation=r.generation and new.assignee='ocworker' and exists(select 1 from engineering_registration_start_marker m where m.task_id=r.task_id and m.claim=r.claim))
   or (old.status='doing' and new.status in ('todo','review') and new.rev=old.rev+1 and new.project=r.project and new.queue_generation=r.generation
    and exists(select 1 from ordinary_launch l where l.task_id=r.task_id and l.claim=r.claim and l.closed in ('committed','stopped')))
 ))
 begin select raise(abort,'OCW_REGISTRATION_HELD'); end;
 create trigger if not exists engineering_registration_task_delete before delete on tasks
 when exists(select 1 from engineering_registration r where r.task_id=old.id and r.state<>'released')
 begin select raise(abort,'OCW_REGISTRATION_HELD'); end;
 create trigger if not exists engineering_registration_admission_guard before insert on task_admissions
 when exists(select 1 from engineering_registration r where r.task_id=new.task_id and r.state<>'released' and
   (r.state<>'ready' or r.claim<>new.identity or not exists(select 1 from engineering_registration_start_marker m where m.task_id=r.task_id and m.claim=r.claim)))
 begin select raise(abort,'OCW_REGISTRATION_HELD'); end;`);
  const get = db.prepare('select * from engineering_registration where admission_id=?');
  const tx = (fn) => {
    db.exec('begin immediate');
    try {
      const v = fn();
      db.exec('commit');
      return v;
    } catch (e) {
      db.exec('rollback');
      if (e instanceof HttpError) throw e;
      deny();
    }
  };
  function assertCard(i, p) {
    const t = db.prepare('select * from tasks where id=?').get(i.devId);
    if (
      !t ||
      t.project !== i.project ||
      t.status !== 'queued' ||
      t.rev !== i.expectedRev ||
      t.queue_generation !== i.generation ||
      t.queued_at !== i.queuedAt ||
      !t.worker_may_take ||
      t.claim_id !== null ||
      t.claim_ttl !== null ||
      t.claim_expires_at !== null ||
      t.done_at !== null ||
      !['opencode', 'ocworker'].includes(t.assignee?.toLowerCase())
    )
      deny();
    if (
      db
        .prepare(
          "select 1 from links l left join tasks p on l.source='#'||p.id where l.kind='blocks' and l.target=? and (p.id is null or p.status<>'done')",
        )
        .get('#' + i.devId)
    )
      deny();
    if (t.checklist !== '[]' && t.checklist !== '') deny();
    const items = db
      .prepare('select num,text,done from checks where task_id=? and removed_at is null order by position,num')
      .all(i.devId);
    pinnedChecklist(p.policy.criterion, items);
    if (policy.projectPolicy.schema === 2) {
      const profileLines = typeof t.body === 'string'
        ? t.body.split(/\r?\n/).filter((line) => /^OCW profile:/.test(line)) : [];
      if (profileLines.length !== 1 || profileLines[0] !== 'OCW profile: ' + i.taskProfile || items.length !== 1) deny();
      const checklist = items.map((item, index) => ({ id: String(index), text: item.text, done: Boolean(item.done), order: index }));
      if (createHash('sha256').update(items[0].text).digest('hex') !== i.criterionSha256 ||
          hash({ body: t.body, checklist }) !== i.taskCardSha256) deny();
    }
  }
  function profileFor(c, sha, at = now()) {
    const { a, i, r } = checkCandidate(c, policy, at);
    const dir = path.join(policy.profilesDir, a.id);
    const file = path.join(dir, 'profile.json');
    if (fs.realpathSync(dir) !== dir || fs.realpathSync(file) !== file) deny();
    const p = loadProfile(file),
      raw = p.raw,
      b = policy.bridges.find((x) => x.executorId === i.executorId);
    if (
      !b ||
      p.configurationSha256 !== sha ||
      raw.scope.taskId !== i.devId ||
      !isDeepStrictEqual(p.request, r) ||
      raw.bridge.admissionId !== a.id ||
      !isDeepStrictEqual(raw.roles, policy.roles) ||
      raw.admissionFile !== path.join(dir, 'admission.json') ||
      raw.policy.commit !== i.sourceCommit ||
      raw.bridge.origin !== b.origin ||
      raw.bridge.serverSpkiSha256 !== b.serverSpkiSha256 ||
      raw.bridge.caFile !== b.caFile ||
      raw.bridge.clientCertFile !== b.clientCertFile ||
      raw.bridge.clientKeyFile !== b.clientKeyFile ||
      raw.bridge.authorityId !== b.authorityId
    )
      deny();
    return { p, i, a, r };
  }
  const authorize = (req) => {
    const h = req.headersDistinct?.[PROVISIONER_HEADER];
    if (!h || h.length !== 1) deny(401);
    const token = /^Bearer (tfcv_[A-Za-z0-9_-]{43})$/.exec(h[0])?.[1];
    if (!token || !timingSafeEqual(tokenHash, createHash('sha256').update(token).digest())) deny(403);
    const action = /^\/task-provisioner\/v1\/(stage|register|activate|read|pins|release)$/.exec(req.url)?.[1];
    if (
      !action ||
      req.method !== 'POST' ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')
    )
      deny(404);
    return action;
  };
  function signed(body, fields) {
    if (!exact(body, [...fields, 'signature']) || body.schema !== 1 || typeof body.signature !== 'string') deny(400);
    const { signature, ...v } = body,
      bytes = Buffer.from(signature, 'base64');
    if (
      bytes.length !== 64 ||
      bytes.toString('base64') !== signature ||
      !verify(null, Buffer.from(canonicalReceiptJson(v)), pub, bytes)
    )
      deny(403);
    return v;
  }
  function currentProfile(row, { requireFresh = false } = {}) {
    if (requireFresh && (row.expires_at <= now() || row.policy_sha !== policyHash)) deny();
    const file = row.profile_path;
    if (!abs(file) || fs.realpathSync(file) !== file) deny();
    const p = loadProfile(file),
      c = JSON.parse(row.candidate);
    if (
      p.configurationSha256 !== row.profile_sha ||
      !isDeepStrictEqual(p.request, c.request) ||
      p.raw.scope.taskId !== row.task_id ||
      p.raw.bridge.admissionId !== row.admission_id ||
      p.raw.bridge.rootScopeHash !== row.root_scope ||
      p.raw.bridge.runnerUid !== row.runner_uid
    )
      deny();
    return p;
  }
  function register(body) {
    const v = signed(body, ['schema', 'candidate', 'profileSha256']);
    return registerValue(v);
  }
  function registerValue(v) {
    if (!hex(v.profileSha256)) deny(400);
    const sha = hash(v.candidate),
      previous = get.get(v.candidate?.admission?.id ?? '');
    if (previous) {
      if (previous.candidate_sha !== sha || previous.profile_sha !== v.profileSha256) deny();
      return response(previous, true);
    }
    const { p, i, a, r } = profileFor(v.candidate, v.profileSha256);
    return tx(() => {
      const old = get.get(a.id);
      if (old) {
        if (old.candidate_sha !== sha || old.profile_sha !== v.profileSha256) deny();
        return response(old, true);
      }
      if (i.expiresAt <= now()) deny();
      assertCard(i, p);
      for (const row of db.prepare("select * from engineering_registration where state<>'released'").all()) {
        const other = currentProfile(row);
        if (
          other.raw.bridge.boot !== p.raw.bridge.boot ||
          other.request.project === r.project ||
          other.request.engineeringScope.repository.toLowerCase() === r.engineeringScope.repository.toLowerCase()
        )
          deny();
      }
      if (db.prepare('select 1 from task_admissions where identity=?').get(r.claimIdentity)) deny();
      if (
        db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_check_policy'").get() &&
        db
          .prepare('select 1 from ordinary_check_policy where invocation=? or (queue_id=? and attempt=?)')
          .get(r.invocation, i.queueId, i.attempt)
      )
        deny();
      if (
        db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_launch'").get() &&
        db
          .prepare('select 1 from ordinary_launch where claim=? or invocation=? or (task_id=? and closed is null)')
          .get(r.claimIdentity, r.invocation, i.devId)
      )
        deny();
      db.prepare(
        `insert into engineering_registration values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null,null,?,null,null)`,
      ).run(
        a.id,
        i.devId,
        i.taskRef,
        i.project,
        i.queueId,
        i.generation,
        i.attempt,
        i.expectedRev,
        i.executorId,
        r.claimIdentity,
        r.invocation,
        p.raw.bridge.rootScopeHash,
        p.raw.bridge.runnerUid,
        v.profileSha256,
        p.filename,
        policyHash,
        sha,
        JSON.stringify(v.candidate),
        p.raw.scope.stateVersion,
        i.expiresAt,
        'registered',
        now(),
      );
      return response(get.get(a.id));
    });
  }
  function stage(body) {
    const v = signed(body, ['schema', 'candidate', 'native']);
    const { candidate, native } = v;
    if (
      !exact(native, ['rootScopeHash', 'boot', 'runnerUid', 'stateVersion']) ||
      !hex(native.rootScopeHash) ||
      !uuid(native.boot) ||
      !pos(native.runnerUid) ||
      !pos(native.stateVersion)
    )
      deny(400);
    const previous = get.get(candidate?.admission?.id ?? '');
    if (previous) {
      const p = currentProfile(previous);
      if (
        previous.candidate_sha !== hash(candidate) ||
        native.rootScopeHash !== p.raw.bridge.rootScopeHash ||
        native.boot !== p.raw.bridge.boot ||
        native.runnerUid !== p.raw.bridge.runnerUid ||
        native.stateVersion !== p.raw.scope.stateVersion
      )
        deny();
      return response(previous, true);
    }
    const { a, i, r } = checkCandidate(candidate, policy, now());
    // Paths and credentials never come from the HTTP body. Only Pack's private
    // service account can create a stage. Native public pins are signed by the
    // preapproved root provisioner; activation still requires the live bridge.
    const parent = policy.profilesDir,
      st = fs.lstatSync(parent);
    if (
      !st.isDirectory() ||
      st.uid !== process.getuid() ||
      (st.mode & 0o7777) !== 0o700 ||
      fs.realpathSync(parent) !== parent
    )
      deny();
    const dir = path.join(parent, a.id),
      file = path.join(dir, 'profile.json');
    const items = db
      .prepare('select num,text,done from checks where task_id=? and removed_at is null order by position,num')
      .all(i.devId);
    if (!items.length || items.length > 16) deny();
    const texts = items.map((x) => x.text),
      criterion = texts.length === 1 ? texts[0] : 'checklist-v1:' + JSON.stringify(texts);
    if (typeof criterion !== 'string' || !criterion.trim() || criterion.length > 1000) deny();
    pinnedChecklist(criterion, items);
    assertCard(i, { policy: { criterion } });
    const { executorId, ...bridge } = policy.bridges.find((x) => x.executorId === i.executorId);
    const raw = {
      schema: 1,
      protocol: 'signed-pair-v1',
      packUid: process.getuid(),
      scope: { taskId: i.devId, stateVersion: native.stateVersion, request: r },
      policy: { commit: i.sourceCommit, artifact: null, criterion },
      roles: policy.roles,
      admissionFile: path.join(dir, 'admission.json'),
      bridge: {
        ...bridge,
        admissionId: a.id,
        rootScopeHash: native.rootScopeHash,
        boot: native.boot,
        runnerUid: native.runnerUid,
      },
    };
    const admission = {
      id: policy.roles.admission.id,
      role: 'worker',
      project: i.project,
      tokenSha256: policy.roles.admission.tokenSha256,
    };
    let temp;
    try {
      if (!fs.existsSync(dir)) {
        temp = fs.mkdtempSync(path.join(parent, '.stage-'));
        fs.chmodSync(temp, 0o700);
        for (const [name, value] of [
          ['profile.json', raw],
          ['admission.json', admission],
        ]) {
          const fd = fs.openSync(path.join(temp, name), 'wx', 0o600);
          try {
            fs.writeFileSync(fd, JSON.stringify(value));
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
        // Persist file names before registration's SQLite commit.
        const tf = fs.openSync(temp, 'r');
        try {
          fs.fsyncSync(tf);
        } finally {
          fs.closeSync(tf);
        }
        fs.renameSync(temp, dir);
        temp = undefined;
        const pf = fs.openSync(parent, 'r');
        try {
          fs.fsyncSync(pf);
        } finally {
          fs.closeSync(pf);
        }
      }
      const p = loadProfile(file);
      if (!isDeepStrictEqual(p.raw, raw) || p.configurationSha256 !== hash(raw)) deny();
      return registerValue({ candidate, profileSha256: p.configurationSha256 });
    } finally {
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  function activate(body) {
    const v = signed(body, ['schema', 'admissionId', 'profileSha256', 'readinessSha256']);
    if (!hex(v.admissionId, 32) || !hex(v.profileSha256) || !hex(v.readinessSha256)) deny(400);
    const row = get.get(v.admissionId);
    if (!row || row.profile_sha !== v.profileSha256 || row.state === 'released') deny();
    if (row.state === 'ready') {
      if (row.readiness_sha !== v.readinessSha256) deny();
      return response(row, true);
    }
    if (row.expires_at <= now() || typeof activateProfile !== 'function') deny();
    const p = currentProfile(row, { requireFresh: true });
    profileFor(JSON.parse(row.candidate), row.profile_sha, row.registered_at);
    try {
      activateProfile(p);
    } catch {
      deny();
    } // independent bridge handshake; no task admission.
    return tx(() => {
      const fresh = get.get(v.admissionId);
      if (
        !fresh ||
        fresh.state !== 'registered' ||
        fresh.profile_sha !== v.profileSha256 ||
        fresh.expires_at <= now() ||
        fresh.policy_sha !== policyHash
      )
        deny();
      assertCard(JSON.parse(fresh.candidate).input, p);
      const n = db
        .prepare(
          "update engineering_registration set state='ready',readiness_sha=?,activated_at=? where admission_id=? and state='registered'",
        )
        .run(v.readinessSha256, now(), v.admissionId);
      if (n.changes !== 1) deny();
      return response(get.get(v.admissionId));
    });
  }
  function release(body) {
    const v = signed(body, ['schema', 'admissionId', 'kind', 'completionId', 'receiptSha256', 'physicalReleaseSha256']);
    if (
      !hex(v.admissionId, 32) ||
      !uuid(v.completionId) ||
      !hex(v.receiptSha256) ||
      !hex(v.physicalReleaseSha256) ||
      !['never-admitted', 'unused', 'stopped', 'terminal'].includes(v.kind)
    )
      deny(400);
    return tx(() => {
      const row = get.get(v.admissionId);
      if (!row) deny();
      if (row.state === 'released') {
        if (!isDeepStrictEqual(JSON.parse(row.release_json), v)) deny();
        return response(row, true);
      }
      const request = JSON.parse(row.candidate).request,
        b = { schema: 1, request, completionId: v.completionId };
      const who = { via: 'key', role: 'authority', id: policy.authority.id };
      const receipt =
        v.kind === 'never-admitted'
          ? readNeverAdmitted(db, row.task_id, b, who)
          : readAuthorityClosureReceipt(db, row.task_id, v.kind, b, who);
      if (receipt.closureReceiptSha256 !== v.receiptSha256) deny();
      const n = db
        .prepare(
          "update engineering_registration set state='released',release_json=?,released_at=? where admission_id=? and state<>'released'",
        )
        .run(JSON.stringify(v), now(), v.admissionId);
      if (n.changes !== 1) deny();
      return response(get.get(v.admissionId));
    });
  }
  function read(body) {
    if (!exact(body, ['schema', 'admissionId']) || body.schema !== 1 || !hex(body.admissionId, 32)) deny(400);
    const row = get.get(body.admissionId);
    if (!row) deny(404);
    return response(row, true);
  }
  function pins(body) {
    const receipt = read(body),
      row = get.get(receipt.admissionId);
    currentProfile(row);
    return { schema: 1, profileSha256: receipt.profileSha256, pins: pairedExecutionPins(row.profile_path) };
  }
  return {
    policy,
    authorize,
    stage,
    register,
    activate,
    release,
    read,
    pins,
    activeRows: () =>
      db.prepare("select * from engineering_registration where state<>'released' order by executor_id").all(),
    activeByTask: (id) =>
      db.prepare("select * from engineering_registration where task_id=? and state<>'released'").get(id),
    profileForRow: currentProfile,
    assertReady: (id, claim) => {
      const row = db
        .prepare("select * from engineering_registration where task_id=? and claim=? and state='ready'")
        .get(id, claim);
      if (!row || row.expires_at <= now() || row.policy_sha !== policyHash) deny();
      return row;
    },
    reader: (project) => {
      const f = policy.authority.files[project];
      if (!Object.hasOwn(policy.authority.files, project) || !f) deny(403);
      const a = openAuthorityHttp(f);
      if (
        a.principal.id !== policy.authority.id ||
        a.tokenSha256 !== policy.authority.tokenSha256 ||
        a.project !== project
      )
        deny();
      return a;
    },
  };
}
