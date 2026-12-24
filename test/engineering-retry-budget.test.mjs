import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { checkEngineeringRetryHistory, validEngineeringRetryBudget } from '../pack-server/lib/engineering-retry-budget.mjs';
const id=1182, taskRef='tfc:pack/pack:1182', project='tfc-scripts';
const input=(generation,retryBudget)=>({devId:id,taskRef,project,generation,...(retryBudget!==undefined&&{retryBudget})});
function row(generation,kind,retryBudget){
  const q=randomUUID(),claim=randomUUID(),invocation=randomUUID(),admission_id='a'.repeat(30)+String(generation).padStart(2,'0');
  const release={schema:1,admissionId:admission_id,kind,completionId:randomUUID(),receiptSha256:String(generation).repeat(64),physicalReleaseSha256:'c'.repeat(64)};
  return {task_id:id,task_ref:taskRef,project,generation,attempt:1,state:'released',queue_id:q,claim,invocation,admission_id,
    candidate:JSON.stringify({input:{...input(generation,retryBudget),queueId:q},request:{claimIdentity:claim,invocation}}),release_json:JSON.stringify(release)};
}
function budget(prior,usedCalls,outputReserved){return {schema:1,priorGeneration:prior.generation,priorQueueId:prior.queue_id,closureSha256:JSON.parse(prior.release_json).receiptSha256,proofSha256:'f'.repeat(64),usedCalls,outputReserved,remainingCalls:12-usedCalls,remainingOutputTokens:15000-outputReserved};}
const verified=(p)=>p.release.receiptSha256;
const held=(f)=>assert.throws(f,{status:409});
test('exact prior stopped registry + canonical proof require even zero and charge arithmetic',()=>{
  const p=row(2,'stopped');const b=budget(p,1,1250);
  assert.equal(validEngineeringRetryBudget(b,3),true);
  checkEngineeringRetryHistory(input(3,b),[p],verified);
  checkEngineeringRetryHistory(input(3,budget(p,0,0)),[p],verified);
  held(()=>checkEngineeringRetryHistory(input(3),[p],verified));
  held(()=>checkEngineeringRetryHistory(input(3,{...b,remainingCalls:12}),[p],verified));
  held(()=>checkEngineeringRetryHistory(input(3,{...b,priorQueueId:randomUUID()}),[p],verified));
  held(()=>checkEngineeringRetryHistory(input(3,{...b,closureSha256:'0'.repeat(64)}),[p],verified));
  held(()=>checkEngineeringRetryHistory(input(3,b),[p],()=> '0'.repeat(64)));
  held(()=>checkEngineeringRetryHistory(input(3,b),[{...p,state:'ready'}],verified));
  held(()=>checkEngineeringRetryHistory(input(3,b),[{...p,task_id:1}],verified));
  held(()=>checkEngineeringRetryHistory(input(3,budget(p,12,10000)),[p],verified));
  held(()=>checkEngineeringRetryHistory(input(3,budget(p,10,15000)),[p],verified));
});
test('cumulative charges cannot reset; no-start successor carries exact counters; later stopped increases',()=>{
  const p=row(2,'stopped'),q=row(3,'never-admitted',budget(p,1,1250)),r=row(4,'stopped',budget(q,1,1250));
  checkEngineeringRetryHistory(input(4,budget(q,1,1250)),[p,q],verified);
  held(()=>checkEngineeringRetryHistory(input(4,budget(q,0,0)),[p,q],verified));
  held(()=>checkEngineeringRetryHistory(input(4,budget(q,2,2500)),[p,q],verified));
  held(()=>checkEngineeringRetryHistory(input(4),[p,q],verified));
  checkEngineeringRetryHistory(input(5,budget(r,3,3000)),[p,q,r],verified);
  held(()=>checkEngineeringRetryHistory(input(5,budget(r,1,100)),[p,q,r],verified));
  held(()=>checkEngineeringRetryHistory(input(5,budget(q,2,2500)),[p,q,r],verified));
});
test('legacy static/no-start remains compatible only without invented charged proof',()=>{
  checkEngineeringRetryHistory(input(1),[],verified);
  checkEngineeringRetryHistory(input(2),[],verified);
  const p=row(1,'never-admitted');
  checkEngineeringRetryHistory(input(2),[p],verified);
  checkEngineeringRetryHistory(input(2,budget(p,0,0)),[p],verified);
  held(()=>checkEngineeringRetryHistory(input(2,budget(p,1,1250)),[p],verified));
  held(()=>checkEngineeringRetryHistory(input(2,budget(p,0,0)),[],verified));
});
