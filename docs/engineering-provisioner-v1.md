# Dynamic bounded-engineering registration (opt-in)

The canonical Pack TaskService owns the durable SQLite reservation. This is **not**
a model gateway, queue, launch authority or blanket permission. It does not create
tracker cards, run provider requests, install native units or widen legacy
bounded-docs or paid-model admission. The separately protected root provisioner
must construct/verify a fresh native scope against the same approved project
policy and prepare the isolated runner, independent controller/witness/effect
roles and mTLS bridge. A start still requires the existing authenticated worker
snapshot, exact signed pair, exclusion and admission/consume protocol.

## Initial deployment (owner-controlled, disabled by default)

- Configure Pack `ENGINEERING_PROVISIONER_POLICY_FILE` with an **absolute** JSON
  file, root-owned mode 0444, nlink 1, all parents root-owned and non-writable,
  no symlinks. Do not mix with static `TASK_PAIRED_PROFILE_FILE`,
  `TASK_PAIRED_PEER_FILE`, `TASK_ADMISSION_HTTP_FILE`,
  `TASK_AUTHORITY_HTTP_FILE`, scoped reconciliation, proxy or legacy rollback.
  Existing active static ordinary launches must first be recovered under their
  original pinned roles. No historical receipt or gate is deleted.
- Policy exact object:
  - `schema:1`, `provisioner:{id:"provisioner:<slug>",tokenSha256,publicKey}`.
    Dedicated 32-byte random URL-safe bearer `tfcv_…`; Ed25519 SPKI public key.
    Never put the secret or private keys in the policy, URL or model runtime.
  - `projectPolicy`: exact copy of root-approved versioned project policy
    `{schema:1,revision,registrySha256,projects:[{id,repository,sourceRef,
    allowedFiles,checks:[{id,tests,expectedNames}],routes:[{executorId,modelId,
    networkProfile}],leaseMs}]}`. Main source ref only; explicit bounded mjs files
    and objective checks; no arbitrary shell, secret-bearing paths, deploy or main
    push. SHA-256 of recursively key-sorted canonical JSON must match candidate.
  - `profilesDir`: pre-created **Pack service-owned** directory 0700,
    absolute real path. Each stage is created only under
    `<profilesDir>/<admissionId>/`, files 0600, atomic publish and fsync. Keep
    these files and released rows for historical pins/receipt retention.
  - `roles`: the five existing exact independent paired-role descriptors,
    same IDs/UIDs/public keys and separate token hashes; not general Pack keys.
  - `authority:{id,tokenSha256,files:{<project>:<absolute private file>}}`,
    same dedicated canonical authority identity/token hash in every project
    file, each file existing separate Pack authority JSON. Include approved
    historical project routes needed for closure reads.
  - `bridges:[{executorId,origin,serverSpkiSha256,caFile,clientCertFile,
    clientKeyFile,authorityId}]`: exact loopback HTTPS reverse tunnels, fixed
    cert/key/service custody per executor.
  - `routeBindings:[{executorId,modelId,gatewayId,model,networkProfile,freeUntil}]`:
    explicit routes for those bridges. Main NVIDIA; second direct Sybil only
    exact approved model 1017/1214, fixed OpenCode route and deadline not later
    than 2026-12-31 10:00 UTC. No provider/API fallback. Set main deadline to
    approved finite policy horizon. All route leases separately bounded.
- Direct OCW API `OCW_TASK_AUTHORITY_POOL_FILE` installs root-owned 0444
  roster `{schema:1,files:{<project>:<absolute private OCW authority JSON>}}`.
  Each file has existing direct OCW authority schema and same isolated
  `ocwu_…` credential identity/hash. The existing independently configured Pack
  loopback authority/admission/controller credentials remain separate; no Pack
  public fallback. Remove static OCW individual authority files for this mode.
- Provisioner routes are **private** Pack control plane only (loopback/approved
  encrypted tunnel). Do not publish them through Caddy/public OCW API; existing
  public/direct authority verified receipt handlers retain their existing auth
  and restrictions. Disable old static configuration only after safe release of
  old active claims. Do not roll back dynamic mode while registered/ready holds
  remain.

## Protocol

All operations POST JSON to `/task-provisioner/v1/<action>`, header
`X-OCW-Provisioner: Bearer tfcv_…` only. Signed operation bodies have a base64
canonical Ed25519 `signature` over the same object without `signature` using
recursively sorted keys, exact UTF-8 bytes and SHA-compatible canonical JSON.

1. `stage`: signed `{schema:1,candidate,native:{rootScopeHash,boot,runnerUid,stateVersion}}`.
   Candidate exact versioned Stage2A bundle `{schema:1,input,admission,request,profile}`.
   Native pins from fresh independently verified root draft; no paths or role
   secrets supplied by client. Server verifies project policy and exact request,
   derives criterion from canonical ordered incomplete checklist, creates Paired
   profile + per-project admission file from fixed policy, atomically reserves
   task/queue/generation/attempt/executor/UID in canonical SQLite. If root draft
   checklist differs, native pins comparison fails and launch stays held.
   `register` is optional migration from already safely staged immutable files:
   signed `{schema:1,candidate,profileSha256}` with exact configuration digest.
2. `pins`: authenticated `{schema:1,admissionId}`, returns
   `{schema:1,profileSha256,pins}` (existing public pairedExecutionPins).
   Outer digest covers full server config; inner target profile digest covers
   protocol/UID/scope/policy/roles. Root compares actual native pins, promotes its
   own scope and verifies native readiness before activation.
3. `activate`: signed `{schema:1,admissionId,profileSha256,readinessSha256}`.
   Actual Pack mTLS paired handshake must succeed; canonical card rechecked
   transactionally, exact registry state becomes ready. Root then reads actual
   existing paired capability before attempting native start. Never infer launch
   or successful work from this response.
4. `read`: authenticated exact `{schema:1,admissionId}` after a lost response.
   Exact signed replays are idempotent and changed identities/digests conflict.
   Stage/register/activate/release/read response:
   `{schema:1,state,admissionId,taskRef,queueId,generation,attempt,executorId,
   claimIdentity,invocation,profileSha256,candidateSha256,expiresAt,replayed}`.
5. `release`: signed `{schema:1,admissionId,kind,completionId,receiptSha256,
   physicalReleaseSha256}`. Root independently observes terminal physical
   release. Server independently verifies exact existing canonical
   `never-admitted|unused|stopped|terminal` closure receipt and digest; no
   inferred release on timeout, expiry, process absence or HTTP error. Released
   records are immutable and cannot re-open. Next task/scope can reserve only
   after canonical release; same old queue/generation/attempt cannot be reused.

Profile artifacts are immutable; expired or failed activation remains a hold
until exact verified closure, including a canonical no-start fence where
applicable. One project/repository may not occupy both lanes concurrently.

## Autonomous engineering report/check (private TLS only)

The two additional exact POST routes are direct **OCW API**, not Pack HTTP:

- `/tasks/<percent-encoded canonical TaskRef>/reconciliation-report`:
  `{claimIdentity,invocation,completionId,artifact}` with UUIDs and the lower-case
  SHA256 of the fixed `ordinary-review.json` artifact. The current consumed
  engineering scope must match, and the independent paired bridge must confirm
  physical drain. The only note created is the digest reference. The immutable
  response includes `schema,taskId,claimIdentity,invocation,completionId,artifact,
  reportId,recordedAt,replayed`. Exact retries return the same report; conflicting
  requests refuse. The report does not constitute a Git effect or completion.
- `/tasks/<percent-encoded canonical TaskRef>/reconciliation-check-signed`:
  exact existing `{scope,signature,operatorSignature}` envelope. Both independent
  pinned signatures are mandatory; the controller only transports them. The
  report ID, artifact, delivery invocation and later completion must match.
  The immutable result is the existing check result; replay cannot update it.
  The engineering-only maximum check ticket window is 90 seconds to accommodate
  independent Git delivery/readback. Legacy/docs tickets retain 10 seconds.

Use the protected root scope controller's existing `Authorization: Bearer ocw_…`
credential over the existing home-only private TLS endpoint, with CA, hostname
and SPKI checked. The updated root ingress source
`maintenance/ocw-provisioner/private-ingress.mjs` forwards only these two exact
encoded routes to loopback OCW:8791, and separately retains the existing /task-provisioner
registration routes and header to Pack:8788. It rejects mixed auth headers,
queries, wrong methods, nonapproved peers/hostnames and arbitrary routes.
The real scoped OCW and Pack authentication remains mandatory; the proxy never
grants a role. No new credentials, general note route, general admin privilege,
or fallback to Pack's public API is added.

**Rollout order:** keep worker paused and all outstanding physical scopes
independently released. First reject these two actions in the **public** OCW
Caddy route, before generic /tasks matching, for every method, e.g.:

~~~caddyfile
@private_lifecycle path_regexp privateLifecycle ^/tasks/.+/reconciliation-(report|check-signed)(/.*)?$
respond @private_lifecycle 404
~~~

Place this in the existing ordered route block; validate candidate and atomically
replace/reload only after CAS against the current Caddy configuration. Test the
public encoded and decoded path variants (POST/GET with missing credentials),
normal task read and health routes. Then install the exact merged Pack and OCW
source and health-check. CAS-backup the installed ingress script, preserving
its root-only custody and current systemd/TLS settings; install the exact
merged private ingress source and restart only that dedicated ingress service.
Check listener address (Tailnet only), private TLS pin, existing registration
read and negative cases; then actual root controller report/check during the
isolated acceptance scope. No need to publish or open the private listener
to the Internet. On rollback keep public denies in place, restore ingress
script by CAS and preserve all report/check ledger records; a held consumed
attempt still requires independently verified closure, never a DB rollback.
