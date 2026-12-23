# Historical canonical closure reader

`readAuthorityClosureReceipt(db, taskId, kind, {schema:1,request,completionId}, who)` is an internal
read-only source seam. Kinds are stopped and terminal. `who` must be a dedicated key/authority identity;
its ID must differ from the three historical pair roles. The module itself creates no producer or root
permit/release operation. Existing default-off private authority transports expose it as a bounded read
with the same configured project restrictions; enabling the paired execution bootstrap is separate.

One SQLite SAVEPOINT snapshot reads existing canonical tables only. It never creates or migrates tables.
The immutable start is read from ordinary_launch.receipt and authenticated start/consume pair statements,
not the latest worker_start_receipt, current task or current key configuration. The shared historical
pair validator checks the existing18-field scope, owner, canonical independent Ed25519 public keys,
stored signatures, principal/claim/invocation/admission digest and state version. The consumed reader
uses the same validator while retaining its separate open-control/current-start gates.

The full frozen request uses the shared exact request validator and admission digest function.
Optional note preserves absent versus empty semantics. Control claim and intent digests reuse the same
pure functions as ordinary reconciliation writes; no digest-array formula is duplicated in the reader.

Stopped requires positive consumed, closed=stopped, canonical revoked control and no terminal receipt
or terminal pair phase. An armed control retains the exact completion and intent digest; an unarmed
control retains the immutable two-role ledger completion. Terminal requires closed=committed, nonrevoked
control, its exact completion/intent digest and the committed worker_reconcile_receipt. The saved
terminal pair phase is mandatory and binds completion/fence/digest without inventing phase/invocation
fields absent from the existing terminal wire protocol.

Both kinds verify the historical controller/effect witness signatures, exact common binding/start,
completion/invocation/report, report time at or after consume, and the original structural effect
conditions. TTL remains structurally bounded, but expiration is not renewed or treated as a new grant.
Current checklist, newest report, revision and pinned acceptance are not rerun to authorize anything.
The canonical durable closed fact is necessary; signed evidence by itself does not establish closure.

The response contains schema1, kind, taskId, startReceipt, verifiedRequest, stateVersion, completionId,
historical controller SPKI/base64/SHA256, closureProofSha256, terminalReceipt and closureReceiptSha256.
For stopped, terminalReceipt is null. For terminal it is the existing recorded summary, including its
original recordedAt. No stopped timestamp, expiration, key or new completion is manufactured.

Canonical JSON uses the existing recursively sorted object encoding and preserved array order.
closureProofSha256 hashes `{pair,evidence}`: pair statements/signatures are ordered start, consume,
then terminal when applicable; evidence is ordered controller, witness with exact stored payload strings
and base64 signatures. closureReceiptSha256 hashes the response without its own hash field.
The opaque hashes identify verified history; they are not independent authorization or proof of root drain.

The dedicated tests construct signed persisted fixture rows, not a production authority or an actual
execution. They cover armed/unarmed stopped and terminal, already expired evidence, database reopen,
replacement latest start/current keys/task revision, read-only total_changes, role/project/task mapping,
and mutations of launch/control/digest/pair signatures/effect signatures/report/terminal state. These
unit fixtures do not establish installed acceptance, end-to-end writer composition or operational rollback.

## Existing writer composition

The existing paired launch fixture additionally invokes `exerciseWrittenClosure` after actual paired
start/consume, independent evidence publication and a real stopped or terminal writer commit. No positive
closed/evidence rows are constructed by SQL in this check. It reopens the reader, configures genuinely new
current evidence keys, replaces only latest-start/current-task context and requires the same historical receipt.
Stopped cases repeat after their real witness TTL elapsed, including the fixture's existing historical ACK.
After a successful read, separately labeled negative SQL corruptions must hold and are rolled back.
This covers actual local writer→reader compatibility; it does not register a closure HTTP endpoint or producer.

## Private closure HTTP and TaskService adapter

The existing private authority transport accepts exact bounded POST
`/task-authority/v1/tasks/:id/verified-closure-receipt` on Pack and
`/task-authority/v1/tasks/<encodeURIComponent(TaskRef)>/verified-closure-receipt` on OCW.
The exact body is `{schema:1,kind:'stopped'|'terminal',request,completionId}`. There are no query aliases,
normalization fallbacks or ordinary credential rights. The same dedicated headers, per-project private
credentials, no-store responses, redirect refusal and bounded request/response transport apply.
An unset private transport remains404; stores without authority reads remain422 without changing storage.

Pack returns the exact canonical reader response. The TFC adapter verifies its exact12-field shape,
closureReceiptSha256, canonical Ed25519 SPKI, requested kind/completion/full request, TaskRef→taskId
mapping and historical start linkage. Consumed and closure share the same response JSON/SPKI verifier.
The adapter returns exactly schema, protocol, kind, taskRef, taskId, verifiedRequest, stateVersion,
completionId, controllerSpkiDerBase64, controllerSpkiSha256, closureProofSha256 and
canonicalClosureReceiptSha256. No Pack scope or terminal/current-task summary is sent to the producer.

A configured TFC adapter advertises consumed/stopped/terminal authorityRead kinds as source capability,
not installed readiness. The actual HTTP fixture reads real committed writer closures through actual
Pack and OCW servers, including stopped evidence already expired and a replaced latest-start context.
It checks exact normalized equality, body/mapping/completion/kind/project/auth failures and default-off/
unsupported behavior. No release producer, root lane release or operational activation is performed.

### Explicit never-admitted fence (bounded-engineering-v1 only)

A reserved local scope can have no Pack start admission (for example a lost
request failed before Pack). A 404, or mere absence of a start receipt, does not
fence a delayed start. Never manufacture an `unused` receipt: that kind requires
an actual enrolled start with consume=0.

Designated controller only, POST on OCW TaskService
`/tasks/<encodeURIComponent(TaskRef)>/reconciliation-no-start` (same authenticated
TaskService base as existing reconciliation; Pack forwards internally to
`/task-paired/v1/tasks/:id/reconciliation-no-start`). Body is exactly
`{claimIdentity,invocation}`, from the explicit current paired engineering
profile. Capability `noStartFence: "never-admitted-v1"` is advertised for that
profile. Pack uses one immediate SQLite transaction to check the exact queued
card revision/generation/project, zero admissions/start/control/launch/effect
receipts and seal an immutable deny record. Response:
`{state:"never-admitted",claimIdentity,invocation,recordedAt}`. A concurrent real
start wins or the fence wins; never both. Exact repeat is historical readback.
Neither task status nor revision changes. Existing database triggers also deny
late legacy start receipt/launch inserts for the fenced identity.

Independent read-only authority uses the **existing** exact POST endpoint
`/task-authority/v1/tasks/<encodeURIComponent(TaskRef)>/verified-closure-receipt`
with `{schema:1,kind:"never-admitted",request,completionId:request.invocation}`.
The normalized receipt has the same versioned closure envelope, with
`kind:"never-admitted"`; internal Pack startReceipt and terminalReceipt are
both null. The canonical digest is bound to the exact immutable fence and
verifiedRequest; no terminal effect or synthetic start is asserted. Historical
readback remains independent from a later, newly-authorized queue attempt.
Root must independently establish genuine never-dispatched physical custody
before release; this receipt proves only server-side absence and denial of the
old admission. It is not a successful attempt, nor an automatic requeue.

Ingress: no new public authority path is needed. A method-scoped Caddy matcher
`method POST` and `path_regexp authority ^/task-authority/v1/tasks/.+/verified-(consume|closure)-receipt$`
continues to forward only these pre-existing paths to OCW, with auth still
checked by OCW. Do not expose a generic Pack path or permit GET.

### Engineering stopped return

A stopped consumed engineering attempt can return to `todo` only with
the existing `reconciliation-stop-evidence` pair proving a releasable
no-effect remainder (controller/witness signatures plus pinned operator
counter-signature). In the same immediate transaction, Pack verifies the exact
current consumed claim/revision/generation/holder and independently checks the
paired Root terminal hold (drained-held or reserved and cancellation marked).
It closes the stopped launch, writes one ordinary status note, increments the
task revision once, clears its assignee, and records the immutable
`ordinary_engineering_stopped_return` audit. Failure of any step rolls the
whole transaction back. A stopped return is not a successful attempt and is
never reclassified as a normal terminal receipt. Historical `stopped` authority
response shape is unchanged; new proof hashes also bind the return audit and
operator remainder signature. Older stopped receipts retain their historical
bytes; docs-profile stop behavior is not changed. Exact signed replay is readback
only, including after a later task revision or restart.
