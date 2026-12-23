# Default-off selected-scope paired bootstrap

`TASK_PAIRED_PROFILE_FILE` is the only new selector. Unset preserves the existing bootstrap; an empty,
partial or conflicting selection refuses startup. The profile is parsed, local custody checked and the
pinned remote handshake completed before openStore/openDev or a listener. Existing generic key ID/hash,
queue hash and authority-reader collisions are also rejected before database creation.

This is source plumbing for one immutable bounded documentation scope, not an installed or activated
backend. It passes explicit existing signed-pair options to openDev only for the selected complete
profile. It changes no direct-panel flag, Worker scheduler/profile installation, model collector or
statistics configuration. No alternate queue, business ledger or migration is introduced.

The private JSON file belongs to the Pack process UID, mode0600, regular single-link, no symlink, at most
16KiB. Its exact fields are schema1, protocol=signed-pair-v1, packUid, scope, policy, roles, admissionFile,
bridge. scope is `{taskId,stateVersion,request}` with the existing full frozen request. Only
main|freellmapi × bounded-docs-review-v1 is accepted by this bootstrap, with nonempty trimmed note,
no NUL, at most1024 UTF-8 bytes. Existing legacy admission remains unchanged when no profile is selected.

policy is exactly `{commit,artifact:null,criterion}`. Null explicitly selects the existing operator-
countersigned artifact policy; the derived existing policy omits artifact and requires operatorKey.
A fixed artifact hash together with operatorKey is invalid before opening the database. The pure
admissionPairScope constructor preserves all18 existing scope positions and canonical null artifact;
no signature version or digest array changes.

The five role records have unique IDs and numeric UIDs, distinct from packUid and runnerUid:

| Role | Record fields | Private HTTP rights |
|---|---|---|
| admission | id,uid,tokenSha256 | Existing dedicated start-admitted/admitted-receipt |
| controller | id,uid,tokenSha256,publicKey | Exact selected-scope reconciliation/control/evidence |
| operator | id,uid,tokenSha256,publicKey | Only reconciliation-check |
| processWitness | id,uid,publicKey | No Pack command credential |
| effectAuthority | id,uid,publicKey | No Pack command credential |

IDs have role-specific prefixes. Signing public keys are canonical Ed25519 SPKI PEM and all four differ.
Signing private keys never appear in the Pack profile or public API. admissionFile is the existing
private admission enrollment and must match its role ID/hash/project. Controller cannot use that
credential or assign its own admission. The derived request/policy/role metadata is frozen.

Bridge configuration is exactly origin, serverSpkiSha256, caFile, clientCertFile, clientKeyFile,
authorityId, admissionId, rootScopeHash, boot, runnerUid. Origin is an exact HTTPS origin without
userinfo/path/query. TLS files are operator-selected absolute paths with bounded process-UID custody;
the client private key is0600 and may not be any role signing key. The remaining files cannot be group/
other writable. The example in pack-server/examples/paired-profile.example.json uses example.invalid,
discarded fixture public keys and nonexistent TLS/admission files: copying it does not produce readiness.

## Synchronous bounded bridge protocol

Pack calls only the fixed CLI helper with the pinned private profile path, operation and full-config
fingerprint. The child reparses and matches this fingerprint, preventing config rereads from silently
retargeting a previously loaded profile. The child environment includes only PATH; rejectUnauthorized
is explicitly true, hostname and server SPKI are checked, mTLS is required, redirects are not followed.
The CLI has a2.5-second absolute request deadline; the parent bounds the entire process to3.5 seconds,
16KiB request and32KiB response. No caller URL, key path, program or dynamic registry is accepted.

The HTTPS paths are `/ocw-paired-authority/v1/handshake|attest|exclude`. The exact envelope is
`{protocol:'ocw-paired-authority/v1',operation,nonce,target,data}`; response substitutes body for data
and echoes the exact operation, nonce and target. target pins authorityId, admissionId, rootScopeHash,
boot, profileSha256 and rolePinsSha256. profileSha256 covers protocol/packUid/scope/policy/roles;
rolePinsSha256 covers the role records. TLS/custody paths are instead pinned by the local full-config
fingerprint and TLS identities; they are not added to the existing signed18-field scope.

Handshake body is exactly `{protocols,rolePinsSha256}`. Bootstrap checks capabilities and identity only.
Restart remains possible before reserve, during dispatch or hold, and after release. Each attest and
exclude requires a fresh phase-specific rootHold. A handshake never authorizes a transition. Required protocol values are
rootLane=persistent-lane/v1, release=canonical-closure-only/v1, attestation=signed-pair-v1,
effect=independent-effect/v1, operator=independent-operator/v1, custody=five-role-uid/v1.
Missing operator/effect/custody implementation is not ready; there is no boolean/default/fixture fallback.
These are assertions from the independently pinned authenticated Root service, not independent code or
OS attestation by this client. Deployment must verify the service actually implements the custody and
closure-only release protocol before it advertises them.

rootHold contains exact grant/lane/profile public records, state/mode/cancellation, retention and
validUntil. Grant pins root scope/owner/claim/invocation/runner/boot; lane and profile pin the same owner.
Retention is canonical-closure-only/v1. Freshness is at most5 seconds and never means lane expiry or
automatic release. Start/consume require reserved/normal/no cancellation. Terminal requires drained-held
or an immutable marked cancellation on a never-dispatched reserved grant. Plain reserved/normal cannot
authorize terminal while dispatch remains possible. Unknown/expired/mismatched facts hold.

Attest signs the existing message bytes: Pack accepts only exact controller/observer signatures matching
the selected scope and keys plus rootHold. Exclude validates the exact selected digest/binding and returns
the caller's original frozen binding object, or terminal true, only after authenticating the structured
Root grant/lane proof. No provider callback manufactures an unconditional success boolean.
Continuous exclusion still depends on the real Root implementation retaining grant/lane through Pack
COMMIT and unknown outcomes, releasing only from accepted canonical closure. This client makes no
status-commit-after-cancellation linearization promise.

## Closed HTTP roles

`X-TFC-Paired-Authority: Bearer tfcp_<43 base64url>` is never a generic Pack key or browser identity.
Its namespace is `/task-paired/v1/worker/reconciliation-capability` and exact selected task routes.
Controller gets only capabilities, fence/control/receipt reads and consume/evidence/arm/revoke/reconcile
posts. Operator gets only check acceptance. Raw path/query/body scope checks reject aliases and wrong
tasks. Existing authority/admission/queue/scoped/Firebase credentials cannot be mixed. Generic Authorization
with tfcp_ is refused even when the profile is disabled. Internal worker/admin role values merely satisfy
existing exact role checks inside openDev; no identity is added to keys.json or global roles.

## Source acceptance boundaries

The tests use a separate fixture mTLS process and actual Pack HTTP, including a completely absent initial
DATA_DIR, selected-scope start/consume, duplicate consume, role denial and malformed/not-ready/collision
failure before DB creation. The fixture has no independent role UIDs or Root database: its signed/grant
responses are explicitly protocol fixtures, not genuine authority or custody acceptance. Real bridge role
services, actual operator/effect sources, reserve-before-start with continuous root lane retention, remote
deployment and installed-version rollback remain required subsequent milestones.

## Publisher and cancellation

Selecting this profile closes the old Pack publisher and commands. An explicit legacy or rollback
selection conflicts with the profile. Manual starts on unrelated tasks remain available.
Pack requires TASK_AUTHORITY_HTTP_FILE before opening the database. The OCW adapter requires the
separate admission, controller and receipt channels described in the OCW README.

A revoke committed before consume has its own verified closure kind `unused`. Its completionId is
the signed invocation UUID. The canonical store verifies the single dual-signed start, full request,
revocation tombstone and zero consumption, with no armed intent, evidence or terminal receipt.
A dispatched unit cannot use this proof. A failed or missing start has no such proof.
The paired controller can arm a terminal intent only after consume in the same SQLite transaction that checks the active claim.

For a bounded document task with several checks, the pinned criterion is
`checklist-v1:` followed by the canonical JSON array of 2–16 distinct item texts
in order, numbered consecutively from one. The entire string is signed by
the operator and effect authority. The start transaction checks the original
open list. Approval records a conditional receipt with an empty applied list.
Only an accepted terminal transaction marks the whole list and enters review,
so a failed commit leaves every item open. The single-item form retains its
original semantics. Stop alone never completes deferred items.

The optional TASK_PAIRED_PEER_FILE selects a second pinned task in the same canonical
store. Both files must have identical role pins, admission transport, project, Pack UID
and boot. Task, slot, runner UID, queue, claim, invocation, enrollment and root scope
must differ. Capabilities are negotiated on both handles. Each private route uses its
task's pinned handle. Neither card can start via the legacy route. The public export
from pairedExecutionPins contains only verification material for the execution host.

The slot identity remains main or freellmapi even if both use NVIDIA. In a scoped
snapshot, activeByExecutor binds the slot, model, task, queue and provider. A shared
provider has a null legacy summary. The earlier unscoped shape retains its checks.

Each member of the pair must have a distinct bridge origin. The exported
pairedMatrix test runs the same Pack and OCW adapter with a Worker driver for
lost responses, restart and cancellation. The bridge roles remain test doubles.
