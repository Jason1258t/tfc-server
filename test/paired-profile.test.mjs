import {bootPairedProfileFixture,bootAuthorityFixture} from './authority-http-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync,fork,spawn} from 'node:child_process';
import {once} from 'node:events';
import {generateKeyPairSync,randomUUID,randomBytes,createHash,X509Certificate} from 'node:crypto';
import {parsePairedProfile,loadPairedProfile} from '../pack-server/lib/paired-profile.mjs';
import {openPairedHttp,PAIRED_HEADER} from '../pack-server/lib/paired-http.mjs';
import {openDev} from '../pack-server/lib/dev.mjs';
import {admissionDigest} from '../pack-server/lib/task-admission.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');

test('Полный профиль — только fixture mTLS/role transport, не genuine custody',async t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'paired-profile-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ca=join(dir,'tls.crt'),key=join(dir,'tls.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=fixture-only','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',ca],{stdio:'ignore'});fs.chmodSync(key,0o600);
  const roleKeys=Object.fromEntries(['controller','operator','processWitness','effectAuthority'].map(name=>[name,generateKeyPairSync('ed25519')]));
  const secrets={admission:'tfca_'+randomBytes(32).toString('base64url'),controller:'tfcp_'+randomBytes(32).toString('base64url'),operator:'tfcp_'+randomBytes(32).toString('base64url')};
  const roles={};let uid=process.getuid()+100;
  for(const name of ['admission','controller','operator','processWitness','effectAuthority'])roles[name]={id:(name==='processWitness'?'process-witness':name==='effectAuthority'?'effect-authority':name)+':fixture',uid:++uid,...(secrets[name]?{tokenSha256:hash(secrets[name])}:{}),...(roleKeys[name]?{publicKey:roleKeys[name].publicKey.export({type:'spki',format:'pem'})}:{})};
  const admissionFile=join(dir,'admission.json');fs.writeFileSync(admissionFile,JSON.stringify({id:roles.admission.id,role:'worker',project:'fixture-docs',tokenSha256:roles.admission.tokenSha256}),{mode:0o600});
  const config={schema:1,protocol:'signed-pair-v1',packUid:process.getuid(),scope:{taskId:1,stateVersion:5,request:{queueId:randomUUID(),generation:1,attempt:1,project:'fixture-docs',expectedRev:1,claimIdentity:randomUUID(),executorId:'main',profileId:'bounded-docs-review-v1',branch:'feat/fixture',invocation:randomUUID(),note:'Проверить документацию'}},policy:{commit:'a'.repeat(40),artifact:null,criterion:'Проверить правку'},roles,admissionFile,bridge:{origin:'https://127.0.0.1:1',serverSpkiSha256:hash(new X509Certificate(fs.readFileSync(ca)).publicKey.export({type:'spki',format:'der'})),caFile:ca,clientCertFile:ca,clientKeyFile:key,authorityId:'fixture',admissionId:'a'.repeat(32),rootScopeHash:'b'.repeat(64),boot:randomUUID(),runnerUid:++uid}};
  const file=join(dir,'profile.json'),faultFile=join(dir,'fault.json'),signersFile=join(dir,'signers.json');
  const save=value=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});save(config);fs.writeFileSync(faultFile,'{}');fs.writeFileSync(signersFile,JSON.stringify({controller:roleKeys.controller.privateKey.export({type:'pkcs8',format:'pem'}),observer:roleKeys.processWitness.privateKey.export({type:'pkcs8',format:'pem'})}),{mode:0o600});
  assert.equal(loadPairedProfile({}),null);
  for(const change of [c=>c.policy.artifact='b'.repeat(64),c=>delete c.roles.effectAuthority,c=>c.roles.operator.uid=c.roles.controller.uid,c=>c.roles.operator.publicKey=c.roles.controller.publicKey,c=>c.roles.operator.publicKey=roleKeys.operator.privateKey.export({type:'pkcs8',format:'pem'}),c=>c.scope.request.note='',c=>c.bridge.origin='http://127.0.0.1:1']){const broken=structuredClone(config);change(broken);save(broken);assert.throws(()=>parsePairedProfile(file));}save(config);
  const bridge=fork(new URL('./paired-role-bridge-fixture.mjs',import.meta.url),[file,signersFile,faultFile],{stdio:['ignore','ignore','pipe','ipc'],execArgv:[]});t.after(async()=>{if(bridge.exitCode===null){const exit=once(bridge,'exit');bridge.kill();await exit;}});bridge.stderr.resume();const [{port}]=await once(bridge,'message',{signal:AbortSignal.timeout(10000)});config.bridge.origin='https://127.0.0.1:'+port;save(config);
  const loaded=loadPairedProfile({TASK_PAIRED_PROFILE_FILE:file});assert.equal(loaded.options.ordinaryLaunchControl,true);assert.ok(Object.isFrozen(loaded.policy));
  for(const fault of [{notReady:true},{wrongTarget:true},{badPins:true},{oldHandshake:true},{redirect:true}]){fs.writeFileSync(faultFile,JSON.stringify(fault));assert.throws(()=>loadPairedProfile({TASK_PAIRED_PROFILE_FILE:file}));}fs.writeFileSync(faultFile,'{}');
  const badPin=structuredClone(config);badPin.bridge.serverSpkiSha256='f'.repeat(64);save(badPin);assert.throws(()=>loadPairedProfile({TASK_PAIRED_PROFILE_FILE:file}));save(config);
  for(const env of [{DEV_RECONCILIATION_SCOPE_FILE:'conflict'},{OCW_PROXY_BASE:'https://example.invalid'},{TASK_ADMISSION_KEY_ID:'foreign'}])assert.throws(()=>loadPairedProfile({TASK_PAIRED_PROFILE_FILE:file,...env}));
  const start={schema:1,state:'current',devId:1,project:config.scope.request.project,queueId:config.scope.request.queueId,generation:1,attempt:1,claimIdentity:config.scope.request.claimIdentity,holder:'ocworker',committedRev:2};
  const binding=Object.freeze({phase:'start',principal:roles.controller.id,start:Object.freeze(start),invocation:config.scope.request.invocation,admissionDigest:admissionDigest(1,config.scope.request,{exclusive:true,pairOwner:loaded.pairOwner}),stateVersion:5});
  const message=JSON.stringify(['ocw-admission-pair-v1',loaded.pairScope,'start',binding,Date.now(),randomUUID()]);assert.equal(loaded.options.attestAdmissionPair.read(message).controller.length,64);assert.equal(loaded.options.verifyAdmissionExclusion(binding).binding,binding);
  const terminalBinding=Object.freeze({principal:roles.controller.id,start:binding.start,completionId:randomUUID(),fence:'a'.repeat(64),admissionDigest:binding.admissionDigest,stateVersion:5});
  assert.throws(()=>loaded.options.verifyAdmissionExclusion(terminalBinding));fs.writeFileSync(faultFile,JSON.stringify({drained:true}));assert.equal(loaded.options.verifyAdmissionExclusion(terminalBinding),true);fs.writeFileSync(faultFile,'{}');

  for(const fault of [{noLane:true},{state:'dispatch-unknown'},{state:'dispatched'},{state:'stop-intent'},{state:'stop-acked'},{drained:true},{mode:'hold'},{state:'released'}]){
    fs.writeFileSync(faultFile,JSON.stringify(fault));
    const restarted=loadPairedProfile({TASK_PAIRED_PROFILE_FILE:file});
    for(const phase of ['start','consume']){
      const current=Object.freeze({...binding,phase});
      assert.throws(()=>restarted.options.verifyAdmissionExclusion(current));
      assert.throws(()=>restarted.options.attestAdmissionPair.read(JSON.stringify(['ocw-admission-pair-v1',loaded.pairScope,phase,current,Date.now(),randomUUID()])));
    }
    if(fault.drained)assert.equal(restarted.options.verifyAdmissionExclusion(terminalBinding),true);
    else assert.throws(()=>restarted.options.verifyAdmissionExclusion(terminalBinding));
  }
  fs.writeFileSync(faultFile,'{}');
  const http=openPairedHttp(loaded),req=(url,name='controller',method='GET')=>({url,method,headers:{'content-type':'application/json'},headersDistinct:{[PAIRED_HEADER]:['Bearer '+secrets[name]]}});
  assert.equal(http.authorize(req('/task-paired/v1/worker/reconciliation-capability')).who.id,roles.controller.id);
  assert.throws(()=>http.authorize(req('/task-paired/v1/tasks/1/reconcile-launch','operator','POST')),{status:403});assert.throws(()=>http.authorize(req('/task-paired/v1/tasks/2/reconciliation-check','operator','POST')),{status:404});assert.throws(()=>http.authorize(req('/task-paired/v1/tasks/%31/reconciliation-check','operator','POST')),{status:404});
  // Свежий startup без DATA_DIR/БД: существующий protocol schema создаётся обычным init.
  const freshDir=join(dir,'fresh-entrypoint');assert.equal(fs.existsSync(freshDir),false);
  const fresh=await bootPairedProfileFixture(freshDir,file);
  try {const response=await fetch(fresh.origin+'/task-paired/v1/worker/reconciliation-capability',{headers:{[PAIRED_HEADER]:'Bearer '+secrets.controller}});assert.equal(response.status,200);assert.equal((await response.json()).reconciliation.version,3);}finally{await fresh.stop();}
  fs.writeFileSync(faultFile,JSON.stringify({notReady:true}));
  const off=await bootAuthorityFixture(join(dir,'off-entrypoint'));
  try {assert.equal((await fetch(off.origin+'/task-paired/v1/worker/reconciliation-capability',{headers:{[PAIRED_HEADER]:'Bearer '+secrets.controller}})).status,404);assert.equal((await fetch(off.origin+'/dev/worker',{headers:{authorization:'Bearer '+secrets.controller}})).status,403);}finally{await off.stop();}fs.writeFileSync(faultFile,'{}');
  // Actual Pack HTTP с fixture bridge: нет separate-UID/genuine Root acceptance.
  const dataDir=join(dir,'actual-pack');const seed=openDev(dataDir);const [,created]=await seed.route('POST',['tasks'],new URLSearchParams(),{title:'fixture',project:config.scope.request.project,status:'queued',checklist:[config.policy.criterion]},{id:'fixture-admin',via:'key',role:'admin',name:'Оператор'});seed.close();assert.equal(created.task.id,1);
  const {origin,stop}=await bootPairedProfileFixture(dataDir,file);t.after(stop);
  const call=(path,name='controller',body,extra={})=>fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{[PAIRED_HEADER]:'Bearer '+secrets[name],...(body!==undefined?{'content-type':'application/json'}:{}),...extra},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const capability=await call('/task-paired/v1/worker/reconciliation-capability');assert.equal(capability.status,200);assert.equal((await capability.json()).reconciliation.version,3);
  const admitted=await fetch(origin+'/task-admission/v1/tasks/1/start-admitted',{method:'POST',headers:{'x-tfc-task-admission':'Bearer '+secrets.admission,'content-type':'application/json'},body:JSON.stringify({...config.scope.request,stateVersion:5,expiresAt:Date.now()+10000})});assert.equal(admitted.status,200);
  const consume={claimIdentity:config.scope.request.claimIdentity,invocation:config.scope.request.invocation,stateVersion:5,expiresAt:Date.now()+10000};assert.equal((await call('/task-paired/v1/tasks/1/reconcile-launch','controller',consume)).status,200);assert.equal((await call('/task-paired/v1/tasks/1/reconcile-launch','controller',consume)).status,409);
  assert.equal((await call('/task-paired/v1/tasks/1/reconcile-launch','operator',consume)).status,403);assert.equal((await call('/task-paired/v1/worker/reconciliation-capability','controller',undefined,{'x-tfc-task-admission':'Bearer '+secrets.admission})).status,403);
  assert.equal((await fetch(origin+'/dev/worker',{headers:{authorization:'Bearer '+secrets.controller}})).status,403);
  await stop();
  for(const fault of [{state:'dispatched'},{drained:true},{mode:'hold'},{state:'released'}]){
    fs.writeFileSync(faultFile,JSON.stringify(fault));
    const restarted=await bootPairedProfileFixture(dataDir,file);
    try {
      const headers={[PAIRED_HEADER]:'Bearer '+secrets.controller,'content-type':'application/json'};
      assert.equal((await fetch(restarted.origin+'/task-paired/v1/worker/reconciliation-capability',{headers})).status,200);
      assert.equal((await fetch(restarted.origin+'/task-paired/v1/tasks/1/reconcile-launch',{method:'POST',headers,body:JSON.stringify(consume)})).status,409);
    }finally{await restarted.stop();}
  }
  fs.writeFileSync(faultFile,'{}');
  // Изменённый bridge config после bootstrap не подменяет закреплённый target CLI.
  const changed=structuredClone(config);changed.bridge.serverSpkiSha256='f'.repeat(64);save(changed);assert.throws(()=>loaded.options.verifyAdmissionExclusion(binding));save(config);
  const notReadyData=join(dir,'not-ready-data');fs.writeFileSync(faultFile,JSON.stringify({notReady:true}));
  const notReady=spawn(process.execPath,[new URL('../pack-server/server.mjs',import.meta.url).pathname],{env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',DATA_DIR:notReadyData,TASK_PAIRED_PROFILE_FILE:file},stdio:['ignore','ignore','pipe']});notReady.stderr.resume();const [notReadyCode]=await once(notReady,'exit');assert.notEqual(notReadyCode,0);assert.equal(fs.existsSync(notReadyData),false);fs.writeFileSync(faultFile,'{}');
  const collisionData=join(dir,'collision-data');fs.mkdirSync(collisionData);fs.writeFileSync(join(collisionData,'keys.json'),JSON.stringify([{id:'other',role:'worker',name:'Обычный ключ',hash:roles.controller.tokenSha256}]));
  const collision=spawn(process.execPath,[new URL('../pack-server/server.mjs',import.meta.url).pathname],{env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',DATA_DIR:collisionData,TASK_PAIRED_PROFILE_FILE:file},stdio:['ignore','ignore','pipe']});collision.stderr.resume();const [collisionCode]=await once(collision,'exit');assert.notEqual(collisionCode,0);assert.deepEqual(fs.readdirSync(collisionData),['keys.json']);
  const data=join(dir,'must-not-exist');const broken=structuredClone(config);delete broken.roles;save(broken);
  const child=spawn(process.execPath,[new URL('../pack-server/server.mjs',import.meta.url).pathname],{env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',DATA_DIR:data,TASK_PAIRED_PROFILE_FILE:file},stdio:['ignore','pipe','pipe']});child.stdout.resume();child.stderr.resume();const [code]=await once(child,'exit');assert.notEqual(code,0);assert.equal(fs.existsSync(data),false);
});
