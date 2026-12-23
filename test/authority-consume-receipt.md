# Canonical consume receipt read seam

`openDev({ authorityReceiptPrincipal })` explicitly enables
`GET tasks/:id/authority-consume-receipt?claimIdentity=<uuid>&invocation=<uuid>`.
Without an explicitly configured private transport the production HTTP bootstrap leaves this option disabled and the route returns 404.
The caller must have `via=key`, `role=authority` and the exact dedicated principal, distinct from
the historical admission, controller and operator. This principal cannot use other Dev routes.
This internal role is not registered in the ordinary keys pool. The dedicated private HTTP authenticator establishes this identity; request JSON is not authentication.

The response describes committed consume history with launch/control openness checked at the read snapshot. Current task revision, checklist and result acceptance are not inferred by this endpoint. It is **not**
a fresh dispatch authorization, root permit, exclusion proof, or a solution to a read-to-start race.
A future permit producer must independently compose root reservation, ordered cancellation/revocation,
host custody and receipt verification. No producer or deployment is provided by this read seam.

Schema 1 has exactly these fields: `schema`, `kind=consumed`, `startReceipt`, `invocation`,
`admissionDigest`, `stateVersion`, `consumedAt`, `historicalScope`, `controllerSpkiDerBase64`,
`controllerSpkiSha256`, `pairProofSha256`, `receiptSha256`.
`historicalScope` is the existing 18-element admission-pair-v1 scope, without reinterpretation.
Controller SPKI is the historical canonical DER base64 in scope element 15, never the current key.
Its fingerprint is SHA-256 of DER bytes. Both persisted phase signatures are verified using the
historical controller and observer public keys; changed scope, owner, digest, state version,
control identity, launch identity, closed/revoked/completing launch or absent consume is refused.

Canonical JSON recursively sorts object keys, preserves array order and uses JSON primitive
encoding without whitespace. `pairProofSha256` hashes the canonical JSON array in **start, consume**
order, each item exactly `{phase,statement,controllerSignature,observerSignature}` with persisted
statement strings and signatures encoded as base64. `receiptSha256` hashes canonical JSON of
the response excluding `receiptSha256` itself. Hashes identify bytes; they do not authenticate
an untrusted endpoint. The future producer must query the authenticated canonical endpoint itself.

The split-role test in `ordinary-launch.test.mjs` exercises this route through an isolated HTTP
adapter, including role rejection, repeat reads, restart/key configuration changes, committed
tampering and closed/revoked state. It uses disposable fixture identities, not production credentials.

## Dedicated private HTTP transport

`TASK_AUTHORITY_HTTP_FILE` is unset by default. When explicitly configured, it names a single-link
regular JSON file owned by the process UID, mode 0600, at most 4096 bytes; symlinks are refused.
Its exact schema is `{id,role,project,tokenSha256}`: `id=authority:<slug>`, `role=authority`,
project is the enrolled project slug and tokenSha256 is lowercase SHA-256 hex of a dedicated
`tfcu_<43 base64url characters>` token. The token is not registered in keys.json or global roles.
The configured identity/hash cannot collide with the ordinary key pool, admission token or configured queue hash.

Only the exact raw path
`GET /task-authority/v1/tasks/:id/consume-receipt?claimIdentity=<uuid>&invocation=<uuid>`
with one `X-TFC-Task-Authority: Bearer <token>` header is accepted. Query order is fixed;
normalization, encoded alternatives, duplicate parameters, bodies and mixed credentials are refused.
The dedicated namespace/header is intercepted before generic authentication, queue commands and proxy forwarding;
the token prefix is refused in generic Authorization even when this transport is disabled.
Success and errors use Cache-Control: no-store. The returned canonical receipt must match the configured project.
Enabling this transport does not enable paired launch, direct panel mode, TaskService producer or dispatch.
Real-server negative tests exercise the default-off and explicitly configured fixture transport. The split-role
fixture additionally starts the actual pack-server/server.mjs against its already committed pair database,
checks a genuine canonical HTTP 200 response against the independently read envelope, project mismatch 403
and generic Authorization 403, then awaits child exit before database cleanup. The module adapter separately
checks historical key rotation. These checks do not enable production pair bootstrap or make a physical task attempt.

Only one canonical store may serve these receipts. Configuring this transport together with OCW_PROXY_BASE
is a startup error: the local database cannot attest the external proxied store, and no fallback is allowed.

## Paired revoked-launch stop evidence

Paired v3 explicitly advertises `stopEvidence=revoked-pair-v1`. Only that composition enables
`POST tasks/:id/reconciliation-stop-evidence` with the existing exact body
`{claimIdentity,source,payload,signature}`. Ordinary `reconciliation-evidence` still refuses revoked controls.
The new route accepts the same independent signed controller/effect witness protocol; it never infers safe
remainder or accepted delivery from root process drain. A first close requires the existing fresh proof
verifier and pinned acceptance. Root never-dispatched consumed grants remain consumed, not unused:
the independent never-dispatched and effect proof authority is separate unfinished integration.

Only consumed, revoked launches can progress. An armed control must retain its exact existing completion
and canonical intent digest; an unarmed control binds both sides to one completion. First close checks
current start, fence and report under one immediate transaction, atomically publishing the final side and
setting `ordinary_launch.closed=stopped`. Terminal commit cannot win after revoke. This closes the launch
reserve only: the route does not change task status, release a root runner lane or create another grant.

A stopped launch accepts only exact persisted signed-payload replay, returning the historical stopped fact.
It does not renew TTL, rerun current pinned acceptance or require the latest task/start receipt. Open launches
retain original freshness and immutable claim/role uniqueness: an expired stored proof remains held for
manual review under #1090; no automatic overwrite, new completion or fresh grant repairs it.
The root producer/release API and Worker stop orchestration remain separate work.

## Verified frozen request through TaskService

The raw GET remains diagnostic. Dedicated private authority credentials additionally permit only
`POST /task-authority/v1/tasks/:id/verified-consume-receipt` with `{schema:1,request}`.
The request has exactly queueId, generation, attempt, project, expectedRev, claimIdentity, executorId,
profileId, branch and invocation, optionally plus note. Absence and empty note are distinct, without
trim/coalescing. A bounded execution profile may separately require nonempty frozen note.
The read helper recomputes the original admission digest through the same extracted pure function
used by admission writes, with the authenticated historical pair owner. No new ledger is created.
POST here is a bounded read, not general write permission. This consumed endpoint verifies consumed only; stopped and terminal use the separate
[verified closure endpoint](authority-closure.md#private-closure-http-and-taskservice-adapter).

OCW exposes the backend-neutral path
`POST /task-authority/v1/tasks/<encodeURIComponent(TaskRef)>/verified-consume-receipt`.
`OCW_TASK_AUTHORITY_HTTP_FILE` is an explicit private JSON enrollment with exact
`{id,role,project,tokenSha256}` (`authority:<slug>`, role authority), owned by the process UID, mode0600,
single-link, bounded4096 bytes. `X-OCW-Task-Authority: Bearer ocwu_<43 base64url>` is separate from all
ordinary OCW credentials. Encoded TaskRef must round-trip exactly; queries, mixed credentials and
normalization alternatives are refused before normal auth. The prefix is refused in generic Authorization.
No role is added to the global pool. Default-off returns404; unsupported stores return422.

The TFC adapter alone maps TaskRef to the private Pack endpoint. Its optional
`OCW_PACK_AUTHORITY_TOKEN_FILE` holds the separate upstream tfcu_ credential (UID ownership,0600,
single-link, at most64 bytes). The adapter requires HTTPS origin or loopback, refuses redirects,
bounds the upstream response, validates exact request equality and canonical response hashes, then
returns `{schema:1,protocol:'task-authority/v1',kind:'consumed',taskRef,taskId,verifiedRequest,stateVersion,
controllerSpkiDerBase64,controllerSpkiSha256,canonicalProofSha256,canonicalReceiptSha256}`.
Producer code does not interpret Pack scope arrays or construct devId URLs. It trusts its explicitly
selected authenticated TaskService authority. No fallback to ordinary Pack credentials or another store exists.

Optional `may.authorityRead` advertises the configured adapter implementation with consumed/stopped/terminal kinds;
it is not an upstream readiness or installed-version claim. Builtin SQLite/Supabase/compatible remain
unsupported without changing storage. Actual upstream refusal/unavailability remains a refusal.
The integration fixture runs real OCW gateway → real Pack → committed paired database, covering absent,
empty and nonempty note grants and digest mismatches. No execution, permit producer or root release is enabled.

The generic `taskId` is obtained from the canonical stored start receipt, never supplied by the request.
The TFC adapter requires it to equal its canonical TaskRef mapping before normalizing the response.
Root enrollment compares this TaskService identity explicitly; Worker core does not parse a numeric suffix.
The upstream response has exactly ten fields. verifiedReceiptSha256 covers canonical JSON of the other nine, including taskId; the hash never includes itself.

## Exact bounded documentation admission pair

Exclusive admission retains the existing freellmapi × ordinary-local-code-v1 path. Only an authenticated
admission-pair composition additionally accepts main or freellmapi × bounded-docs-review-v1.
That pair requires an immutable nonempty note equal to its trimmed value, without NUL and at most1024
UTF-8 bytes. Executor/profile/note remain bound by the unchanged admission digest and existing signed
18-element scope binding; no version, scope order or table changes. Other exclusive pairs are refused.
Legacy snapshot `assigned()` rules are not expanded. Paired bounded admission/consume relies on the
configured independent exclusion source; it does not gain a legacy snapshot fallback.

The paired fixture covers both executors through in-process Pack start/consume routes, followed by real
Pack/TaskService normalized-authority HTTP reads with the complete frozen request. It does not prove a full
HTTP start/consume lifecycle. Negative cases include missing/malformed note, unsupported
executor/profile and missing pair policy. Legacy admission and assignment regressions remain separate.
Fixture signing/exclusion is not production custody. This source compatibility does not activate a
profile, configure production authorities or permit a real task/model call.
