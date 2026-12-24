import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { HttpError } from './util.mjs';
import { canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { pinnedChecklist } from './ordinary-check-approval.mjs';
import { checkEngineeringRetryHistory } from './engineering-retry-budget.mjs';

const deny = () => { throw new HttpError(409, 'Engineering automatic retry held'); };
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), [...keys].sort());
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hash = (v) => createHash('sha256').update(canonicalReceiptJson(v)).digest('hex');
const ROUTE_KEYS = ['executorId','modelId','model','gatewayId','networkProfile'];
const BUDGET_KEYS = ['usedCalls','outputReserved','remainingCalls','remainingOutputTokens'];
const projection = (v, keys) => Object.fromEntries(keys.map((k) => [k, v[k]]));
export const retryRequestFields = [
  'schema','priorAdmissionId','priorQueueId','priorGeneration','closureSha256','physicalReleaseSha256','openRev','taskRef',
  'project','sourceCommit','openWitnessSha256','policySha256','failureClass','requestedTier','route','retryBudget',
];

// Only the already authenticated and root-signed provisioner can call this.
// This journal and the canonical enqueue share one SQLite write transaction.
export function openEngineeringAutoRetry(db, { policy, tx, now, verifyClosure, workerNick = 'OpenCode' }) {
  db.exec(`create table if not exists engineering_retry_intent(
    prior_admission_id text primary key, task_id integer not null, generation integer not null,
    request_sha text not null unique, request_json text not null, receipt_json text not null,
    queued_rev integer not null, queued_at integer not null, recorded_at integer not null, policy_sha text not null,
    unique(task_id,generation));
    create trigger if not exists engineering_retry_intent_no_update before update on engineering_retry_intent
      begin select raise(abort,'OCW_RETRY_INTENT_IMMUTABLE'); end;
    create trigger if not exists engineering_retry_intent_no_delete before delete on engineering_retry_intent
      begin select raise(abort,'OCW_RETRY_INTENT_IMMUTABLE'); end;`);
  const get = db.prepare('select * from engineering_retry_intent where prior_admission_id=?');
  const priorRows = (id,generation) => db.prepare('select * from engineering_registration where task_id=? and generation<? order by generation,attempt').all(id,generation);
  const policySha256 = hash(policy.projectPolicy), serverPolicySha256 = hash(policy);

  function assertIntent(input) {
    const row = db.prepare('select * from engineering_retry_intent where task_id=? and generation=?').get(input.devId,input.generation);
    if (!row) return; // manual owner-authorized canonical enqueue still supported
    const v = JSON.parse(row.request_json), receipt = JSON.parse(row.receipt_json), b = input.retryBudget;
    if (
      row.request_sha !== hash(v) || row.policy_sha !== serverPolicySha256 || receipt.policySha256 !== policySha256 || input.policySha256 !== receipt.policySha256 ||
      input.taskRef !== receipt.taskRef || input.project !== receipt.project || input.sourceCommit !== v.sourceCommit ||
      input.expectedRev !== row.queued_rev || input.queuedAt !== row.queued_at ||
      !same(projection(input,ROUTE_KEYS),v.route) || !b || b.priorGeneration !== v.priorGeneration ||
      b.priorQueueId !== v.priorQueueId || b.closureSha256 !== v.closureSha256 || b.proofSha256 === v.openWitnessSha256 ||
      !same(projection(b,BUDGET_KEYS),v.retryBudget)
    ) deny();
  }

  function retry(v) {
    const legacy = v?.failureClass === 'legacy-no-response-owner-approved';
    if (
      !exact(v,[...retryRequestFields,...(legacy?['ownerGrantSha256']:[])]) || v.schema!==1 ||
      typeof v.priorAdmissionId!=='string' || !/^[a-f0-9]{32}$/.test(v.priorAdmissionId) || !uuid(v.priorQueueId) ||
      !pos(v.priorGeneration) || !pos(v.openRev) || !sha(v.policySha256) || !sha(v.closureSha256) || !sha(v.physicalReleaseSha256) || !sha(v.openWitnessSha256) ||
      !['route-transport-exhausted','legacy-no-response-owner-approved'].includes(v.failureClass) || (legacy&&!sha(v.ownerGrantSha256)) ||
      !['S','A','B','C'].includes(v.requestedTier) || !exact(v.route,ROUTE_KEYS) || !exact(v.retryBudget,BUDGET_KEYS) ||
      typeof v.taskRef!=='string' || !/^tfc:pack\/pack:[1-9]\d{0,14}$/.test(v.taskRef) ||
      typeof v.sourceCommit!=='string' || !/^[a-f0-9]{40}$/.test(v.sourceCommit)
    ) deny();
    const requestSha = hash(v), devId = Number(v.taskRef.split(':').at(-1));
    if (!pos(devId)) deny();
    return tx(() => {
      const existing = get.get(v.priorAdmissionId);
      if (existing) {
        if (existing.request_sha !== requestSha || !same(JSON.parse(existing.request_json),v)) deny();
        return {...JSON.parse(existing.receipt_json),replayed:true};
      }
      if (v.policySha256!==policySha256) deny();
      const old = db.prepare('select * from engineering_registration where admission_id=?').get(v.priorAdmissionId);
      if (!old || old.state!=='released' || old.task_id!==devId || old.task_ref!==v.taskRef || old.project!==v.project ||
          old.queue_id!==v.priorQueueId || old.generation!==v.priorGeneration || old.attempt!==1) deny();
      const candidate = JSON.parse(old.candidate), release = JSON.parse(old.release_json);
      if (release.kind!=='stopped' || release.receiptSha256!==v.closureSha256 || release.physicalReleaseSha256!==v.physicalReleaseSha256 ||
          candidate.input.sourceCommit!==v.sourceCommit || release.admissionId!==v.priorAdmissionId) deny();
      const returned = db.prepare('select * from ordinary_engineering_stopped_return where claim=?').get(old.claim);
      if (!returned || returned.task_id!==devId || returned.generation!==v.priorGeneration || returned.from_rev!==old.expected_rev+1 ||
          returned.to_rev!==v.openRev || returned.to_rev!==returned.from_rev+1 || returned.completion!==release.completionId || !pos(returned.recorded_at)) deny();
      const launch = db.prepare('select * from ordinary_launch where claim=?').get(old.claim);
      if (!launch || launch.task_id!==devId || launch.invocation!==old.invocation || launch.closed!=='stopped' || !pos(launch.consumed)) deny();
      const task = db.prepare('select * from tasks where id=?').get(devId);
      if (!task || task.status!=='todo' || task.project!==v.project || task.rev!==v.openRev || task.queue_generation!==v.priorGeneration ||
          task.queued_at!==null || task.assignee!==null || task.claim_id!==null || task.claim_ttl!==null || task.claim_expires_at!==null ||
          task.done_at!==null || task.worker_may_take!==1 || task.branch!==candidate.request.branch) deny();
      const pin = db.prepare('select policy from ordinary_check_policy where invocation=?').get(old.invocation);
      if (!pin) deny();
      const checklistPin=JSON.parse(pin.policy);
      if (checklistPin.devId!==devId || checklistPin.invocation!==old.invocation || checklistPin.branch!==candidate.request.branch ||
          checklistPin.project!==v.project || checklistPin.queueId!==v.priorQueueId || checklistPin.generation!==v.priorGeneration ||
          checklistPin.attempt!==1 || checklistPin.baseRev!==old.expected_rev || checklistPin.commit!==v.sourceCommit || !same(checklistPin.engineeringScope,candidate.request.engineeringScope)) deny();
      pinnedChecklist(checklistPin.criterion,db.prepare('select num,text,done from checks where task_id=? and removed_at is null order by position,num').all(devId));
      if (db.prepare("select 1 from ordinary_launch where task_id=? and closed is null").get(devId) ||
          db.prepare("select 1 from engineering_registration where task_id=? and state<>'released'").get(devId) ||
          db.prepare("select 1 from links l left join tasks p on l.source='#'||p.id where l.kind='blocks' and l.target=? and (p.id is null or p.status<>'done')").get('#'+devId)) deny();
      const project = policy.projectPolicy.projects.find(p=>p.id===v.project),
        target = policy.routeBindings.find(r=>same(projection(r,ROUTE_KEYS),v.route)),
        source = policy.routeBindings.find(r=>same(projection(r,ROUTE_KEYS),projection(candidate.input,ROUTE_KEYS)));
      if (!project || project.repository!==candidate.input.repository || !target || !source || !['S','A','B','C'].includes(source.tier) ||
          target.tier!==v.requestedTier || target.freeUntil<=now() ||
          !project.routes.some(r=>r.executorId===target.executorId&&r.modelId===target.modelId&&r.networkProfile===target.networkProfile) ||
          (target.executorId===source.executorId&&target.modelId===source.modelId)) deny();
      // Verify the exact root counters against the prior immutable registration
      // history and canonical closure. The newly queued proof does not exist yet.
      const generation = v.priorGeneration+1, rev = v.openRev+1;
      if (!Number.isSafeInteger(generation)||!Number.isSafeInteger(rev)) deny();
      checkEngineeringRetryHistory({devId,taskRef:v.taskRef,project:v.project,generation,retryBudget:{schema:1,
        priorGeneration:v.priorGeneration,priorQueueId:v.priorQueueId,closureSha256:v.closureSha256,proofSha256:v.openWitnessSha256,...v.retryBudget}},priorRows(devId,generation),verifyClosure);
      const queuedAt = now();
      if (!pos(queuedAt) || queuedAt<=candidate.input.queuedAt || queuedAt<returned.recorded_at || !/^(?:opencode|ocworker)$/i.test(workerNick)) deny();
      const changed = db.prepare(`update tasks set status='queued',assignee=?,queued_at=?,queue_generation=?,updated_at=?,rev=?
        where id=? and status='todo' and rev=? and queue_generation=? and queued_at is null and claim_id is null and assignee is null and worker_may_take=1`).run(workerNick,queuedAt,generation,queuedAt,rev,devId,v.openRev,v.priorGeneration);
      if (changed.changes!==1) deny();
      const receipt={schema:1,kind:'engineering-retry-queued-v1',priorAdmissionId:v.priorAdmissionId,taskRef:v.taskRef,project:v.project,
        priorGeneration:v.priorGeneration,generation,openRev:v.openRev,rev,queuedAt,route:v.route,retryBudget:v.retryBudget,
        openWitnessSha256:v.openWitnessSha256,policySha256};
      db.prepare('insert into engineering_retry_intent values(?,?,?,?,?,?,?,?,?,?)').run(v.priorAdmissionId,devId,generation,requestSha,JSON.stringify(v),JSON.stringify(receipt),rev,queuedAt,queuedAt,serverPolicySha256);
      const note=db.prepare('insert into notes(task_id,author,kind,text,created_at) values(?,?,?,?,?)');
      note.run(devId,policy.provisioner.id,'status','todo → queued',queuedAt);
      note.run(devId,policy.provisioner.id,'system',`Engineering retry ${v.priorAdmissionId}: ${target.modelId}, ${v.failureClass}, cumulative budget ${v.retryBudget.usedCalls} calls / ${v.retryBudget.outputReserved} tokens`,queuedAt);
      return {...receipt,replayed:false};
    });
  }
  return {retry,assertIntent};
}
