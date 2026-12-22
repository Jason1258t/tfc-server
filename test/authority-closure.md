# Historical canonical closure reader

`readAuthorityClosureReceipt(db, taskId, kind, {schema:1,request,completionId}, who)` is an internal
read-only source seam. Kinds are stopped and terminal. `who` must be a dedicated key/authority identity;
its ID must differ from the three historical pair roles. This module has no HTTP registration,
TaskService adapter capability, producer, root permit/release operation or activation option.
Configured upstream project restrictions remain the responsibility of any future private transport.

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
