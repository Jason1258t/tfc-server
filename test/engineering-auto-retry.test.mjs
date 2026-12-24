import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { openDev } from '../pack-server/lib/dev.mjs';
import { openEngineeringAutoRetry } from '../pack-server/lib/engineering-auto-retry.mjs';
import { canonicalReceiptJson } from '../pack-server/lib/authority-consume-receipt.mjs';
const hash=(v)=>createHash('sha256').update(canonicalReceiptJson(v)).digest('hex');
const routeA={executorId:'main',modelId:'nvidia-a',gatewayId:'nvidia-api',model:'nvidia/nvidia/a',networkProfile:'tunnel'};
const routeB={...routeA,modelId:'nvidia-b',model:'nvidia/nvidia/b'};
const sourceCommit='c'.repeat(40),scope={repository:'fixture/repo',sourceCommit};
const deny=(f)=>assert.throws(f,{status:409});
async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'auto-retry-')); const seed=openDev(dir);
  const [,r]=await seed.route('POST',['tasks'],new URLSearchParams(),{title:'fixture',project:'fixture',checklist:['Verify']},{via:'key',role:'admin',id:'fixture',name:'fixture'});
  seed.close();const id=r.task.id,taskRef='tfc:pack/pack:'+id;
  const db=new DatabaseSync(join(dir,'dev.db'));t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
  // Isolated fixture for already verified historical admission. Production passes
  // the existing independently verifying authority receipt callback, never this test callback.
  const priorAdmissionId='a'.repeat(32),claim=randomUUID(),invocation=randomUUID(),priorQueueId=randomUUID(),completionId=randomUUID(),branch='ocw/fixture/test';
  const candidate={input:{devId:id,taskRef,project:'fixture',generation:1,queueId:priorQueueId,sourceCommit,repository:'fixture/repo',queuedAt:1000,...routeA},request:{claimIdentity:claim,invocation,branch,engineeringScope:scope}};
  const closureSha256='b'.repeat(64),physicalReleaseSha256='d'.repeat(64);
  const release={schema:1,admissionId:priorAdmissionId,kind:'stopped',completionId,receiptSha256:closureSha256,physicalReleaseSha256};
  db.exec(`create table engineering_registration(admission_id text,task_id integer,task_ref text,project text,queue_id text,generation integer,attempt integer,expected_rev integer,claim text,invocation text,candidate text,state text,release_json text);
    create table if not exists ordinary_launch(task_id integer,claim text,principal text,invocation text,receipt text,consumed integer,closed text);
    create table if not exists ordinary_engineering_stopped_return(claim text,completion text,task_id integer,from_rev integer,to_rev integer,generation integer,report_id integer,recorded_at integer);
    create table if not exists ordinary_check_policy(invocation text,queue_id text,attempt integer,policy text);`);
  db.prepare("update tasks set status='todo',rev=4,queue_generation=1,branch=?,queued_at=null,assignee=null where id=?").run(branch,id);
  db.prepare('insert into engineering_registration values(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(priorAdmissionId,id,taskRef,'fixture',priorQueueId,1,1,2,claim,invocation,JSON.stringify(candidate),'released',JSON.stringify(release));
  db.prepare('insert into ordinary_launch values(?,?,?,?,?,?,?)').run(id,claim,'controller',invocation,'{}',1500,'stopped');
  db.prepare('insert into ordinary_engineering_stopped_return values(?,?,?,?,?,?,?,?)').run(claim,completionId,id,3,4,1,5,2000);
  db.prepare('insert into ordinary_check_policy values(?,?,?,?)').run(invocation,priorQueueId,1,JSON.stringify({devId:id,project:'fixture',invocation,queueId:priorQueueId,generation:1,attempt:1,baseRev:2,commit:sourceCommit,engineeringScope:scope,branch,criterion:'Verify'}));
  const policy={provisioner:{id:'provisioner:fixture'},projectPolicy:{projects:[{id:'fixture',repository:'fixture/repo',routes:[routeA,routeB].map(({executorId,modelId,networkProfile})=>({executorId,modelId,networkProfile}))}]},routeBindings:[{...routeA,tier:'A',freeUntil:10000},{...routeB,tier:'A',freeUntil:10000}]};
  const tx=(fn)=>{db.exec('begin immediate');try{const v=fn();db.exec('commit');return v}catch(e){db.exec('rollback');throw e}};
  let proof=closureSha256;
  const auto=openEngineeringAutoRetry(db,{policy,tx,now:()=>3000,verifyClosure:(prior)=>{assert.equal(prior.release.completionId,completionId);assert.equal(prior.claim,claim);return proof;}});
  const request={schema:1,priorAdmissionId,priorQueueId,priorGeneration:1,closureSha256,physicalReleaseSha256,openRev:4,taskRef,project:'fixture',sourceCommit,openWitnessSha256:'e'.repeat(64),policySha256:hash(policy.projectPolicy),failureClass:'route-transport-exhausted',requestedTier:'A',route:routeB,retryBudget:{usedCalls:1,outputReserved:1250,remainingCalls:11,remainingOutputTokens:13750}};
  return {auto,request,db,id,wrongProof:()=>proof='0'.repeat(64)};
}
test('genuine released retry queues same card once; lost reply replays immutable receipt and exact target',async(t)=>{
  const {auto,request,db,id}=await fixture(t);
  const receipt=auto.retry(request);assert.equal(receipt.rev,5);assert.equal(receipt.generation,2);assert.equal(receipt.queuedAt,3000);assert.equal(receipt.replayed,false);
  assert.deepEqual(auto.retry(request),{...receipt,replayed:true});
  const current=db.prepare('select status,rev,queue_generation,queued_at,assignee from tasks where id=?').get(id);
  assert.deepEqual({...current},{status:'queued',rev:5,queue_generation:2,queued_at:3000,assignee:'OpenCode'});
  assert.equal(db.prepare("select count(*) n from notes where task_id=? and text='todo → queued'").get(id).n,1);
  deny(()=>auto.retry({...request,route:routeA}));
  const i={devId:id,taskRef:request.taskRef,project:'fixture',generation:2,expectedRev:5,queuedAt:3000,sourceCommit,policySha256:request.policySha256,...routeB,
    retryBudget:{schema:1,priorGeneration:1,priorQueueId:request.priorQueueId,closureSha256:request.closureSha256,proofSha256:'f'.repeat(64),...request.retryBudget}};
  auto.assertIntent(i);
  deny(()=>auto.assertIntent({...i,modelId:'changed'})); deny(()=>auto.assertIntent({...i,expectedRev:6}));
  deny(()=>auto.assertIntent({...i,retryBudget:{...i.retryBudget,usedCalls:0,outputReserved:0,remainingCalls:12,remainingOutputTokens:15000}}));
  deny(()=>auto.assertIntent({...i,retryBudget:{...i.retryBudget,proofSha256:request.openWitnessSha256}}));
  assert.throws(()=>db.prepare('delete from engineering_retry_intent').run(),/IMMUTABLE/);
});
test('wrong route/tier/revision, unknown/429, legacy without grant, exhausted budget and missing closure leave task untouched',async(t)=>{
  const {auto,request,db,id,wrongProof}=await fixture(t);
  for(const bad of [{...request,route:routeA},{...request,route:{...routeB,model:'paid'}},{...request,requestedTier:'S'},
    {...request,openRev:3},{...request,failureClass:'account429'},{...request,failureClass:'unknown'},
    {...request,failureClass:'legacy-no-response-owner-approved'},
    {...request,retryBudget:{usedCalls:12,outputReserved:15000,remainingCalls:0,remainingOutputTokens:0}},
    {...request,policySha256:'0'.repeat(64)},{...request,physicalReleaseSha256:'0'.repeat(64)}]) deny(()=>auto.retry(bad));
  wrongProof();deny(()=>auto.retry(request));
  assert.equal(db.prepare('select rev from tasks where id=?').get(id).rev,4);
  assert.equal(db.prepare('select count(*) n from engineering_retry_intent').get().n,0);
});
