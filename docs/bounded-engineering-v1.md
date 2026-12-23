# bounded-engineering-v1 — source only, no live enabling

Base: tfc-server ba8b2670b42a11b9bef497a6bfbc1d0818198139. Existing docs review and legacy admission remain distinct; no production files, models, tracker cards or credentials touched.

## Request and pinned descriptor

Existing signed-pair v1 request fields unchanged; profileId `bounded-engineering-v1` adds mandatory `engineeringScope`:
```json
{"sourceCommit":"<40 hex>","repository":"<exact owner/repo>","destinationRef":"refs/heads/ocw/<project>/<devId>-<generation>-<attempt>-<invocation first 12>","scopeSha256":"<64 hex>"}
```
request.branch exactly destinationRef minus refs/heads/. No main, force update, arbitrary branch. Project slug independently bound from TaskRef source namespace `tfc:pack/pack:<devId>`. Protected descriptor hashed by trusted controller/witness using canonical recursively sorted-key JSON (same canonicalReceiptJson), exact object:
```
{schema:1,profileId:'bounded-engineering-v1',taskRef,project,repository,sourceCommit,destinationRef,executorId,queueId,generation,attempt,expectedRev,claimIdentity,invocation,files}
```
files sorted unique exact eligible existing public paths. Current narrow scope is ASCII .mjs, not arbitrary tools. Source policy.commit must match sourceCommit; existing criterion/checklist pinned. Server pins digest and fields; external trusted checker must verify the protected descriptor and whole artifact, not only syntax. Admission digest uses original ordered array plus final `[sourceCommit,repository,destinationRef,scopeSha256]`; signed pair scope original 18 elements plus at index 18 normalized scope object keys in order listed above. Docs old bytes unchanged.

Bridge handshake requires extra field engineeringEffect:'git-branch-created-v1' only for engineering. Both lanes use existing shared five independent role keys (not model keys), unique bridge/Root held scope/runner UID/task/queue/invocation/claim, different actual projects/repos/scope hashes. Snapshot requires activeByExecutor direct NVIDIA per engineering lane. Paired Pack profiles use separate project-pinned admissionFile, same role admission identity/token, routing by exact task id. Pack `TASK_AUTHORITY_PEER_HTTP_FILE` needed for second engineering project, both files same read-only authority identity/token but distinct exact project. OCW API `OCW_TASK_AUTHORITY_PEER_HTTP_FILE` same model; request project exact, peer only engineering. All credentials are owner-provisioned separately; no default launch. Explicit TaskService admission and readback use existing endpoints; no Pack legacy fallback from Worker.

## Effect/terminal
Artifact exact `{sourceCommit,changes:[{file,before,after,content}]}` hashes before/after SHA256, content UTF-8 bytes after hash, unique bounded .mjs edits, artifact SHA256(JSON.stringify(artifact)). Report remains `ordinary-review.json sha256 <artifactDigest>` for compatibility.
Existing `POST /task-paired/v1/tasks/<id>/reconciliation-check`: scope existing fields receipt,invocation,reportId,commit,artifact,num,criterion,issuedAt,validUntil; protocol now ordinary-engineering-check-v1; add engineeringScope, effect:
```
{kind:'git-branch-created-v1',repository,destinationRef,sourceCommit,resultCommit,artifactSha256,scopeSha256}
```
External independent effect authority signs exact JSON scope; operator countersigns same scope under existing ordinary-operator-v1 array. Checker verifies actual canonical ref/resultCommit, exact source single parent, actual file hashes/diff, semantic/CI criteria and authority before signing. Controller no private witness or operator key. Operator approval alone does not mark checklist; all checks committed atomically only with terminal effect.
Existing `reconciliation-evidence` envelope source/controller or witness, ocw-ordinary-v1. Controller success unchanged: released:true, exclusiveTerminal:true. Witness success: acceptance:'verified', requiredDelivery:'verified', noIrreversibleEffect:false, artifact, acceptedCheck (scope minus times), effect identical to acceptedCheck.effect. Other effect, no effect, missing receipt or mismatched approval fails closed. Partial/failed may return only zero effect and signed remainder, no pending unknown; remainder signature scope adds engineeringScope after protocol, before binding. Engineering successful effect may not close through stopped path. Historical verified terminal closure checks both persisted signatures and exact historical ticket in addition to pair, witness and terminal receipts. Network loss means read existing verified receipt, never retry consume/effect without proof. Final state review, not done/deployed.

## Validation scope
Existing Paired bridge fixture uses real mTLS loopback/SQLite/TaskService and two local ephemeral git repos, separate Ed25519 keys in fixture process; no native Linux role UID/cgroups, real GitHub or external checker in production proven. Fixture verifies canonical named local branch and exact source/result/contents before signing; this tests server acceptance ABI, not production quality or actual model. Deployment requires paired Worker bridge+controller+effect checker implemented and independently verified, actual project routing canary and explicit owner acceptance. Server alone never claims production feature enabled.
