# OCW #1048: fenced terminal receipt, persistence stage

This change is deliberately inert on existing deployments: no new HTTP route, config flag, default schema change or worker behavior. The server-side `openDev` test seam takes a synchronous `verifyReconciliationAuthority` verifier. Without it, `attemptReconciliation` is null. A future paired integration must not enable the seam merely because the caller has a legacy worker key.

## Inputs and invariants

- The trusted client first needs an immutable ordinary-start receipt with a stable authenticated principal, task ID, queue UUID, generation, attempt, claim UUID, accepted revision, recorded owner and project. Gateway negotiation, exact source capture at ordinary admission, and recovery of a lost start response are separate work. The old runner sends only queue UUID and generation and is not eligible.
- Bind a deterministic completion UUID to the exact attempt and an evidence fence, not to the current card after a 409. The evidence fence includes revision, the stable checklist view, latest note ID and latest exact report. The authoritative terminal record must bind the report ID and exact accepted checks/delivery. Human checklist or note updates need not change task revision; a mismatched fence rejects the mutation. Do not retry with a newly read fence after conflict.
- A fresh, same-principal signed scheduler publication can veto the mutation if the task is waiting or active; this bounded UI snapshot can never authorize it. A distinct, least-privilege controller authority must read persisted exact terminal evidence and rule out additional active, pending, parallel, retry or resume attempts at the shared boundary. Credential separation from models/runners and a safe publication link are required before wiring a route.
- Both endpoints (when wired) require a dedicated authenticated principal whose identifier can be verified against exact admission authority. Existing generic PATCH and TaskService claim/release are not substitutes.
- The SQLite immediate transaction fences the current status, revision, owner, project, branch, queue generation, attempt and checklist/report state. It writes one audit status note and one immutable idempotency receipt atomically. An exact replay returns the original receipt even after a later manual edit; its meaning is the recorded operation, not the current task state. Read-back requires the same stable principal. A different payload cannot reuse a completion UUID, and no second completion UUID may modify the same accepted claim.
- `review`: verified terminal acceptance, required delivery, associated report, all checklist items complete. `todo`: proof of terminal and safe to relinquish current owner. Unknown, unsupported, runner-only success, or conflict: no mutation. Never `done`, `queued`, start, delivery or resume. The separate receipt schema preserves read-back after later manual edits/deletion.

## Acceptance and release order

1. Merge persistence-only stage after exact Linux Node22/24 CI. It has no production schema/runtime effect without the trusted verifier.
2. Implement paired admission, controller receipt/outbox and dedicated boundary before exposing HTTP. Ordinary work, legacy clients and separate TaskService lease path must be unaffected. Hold terminal authority and always fail closed for absent/expired proof; don't infer identity from public history. Include route-level authorization and controller restart/lost-response tests.
3. Deploy Pack first with the pilot disabled, then the compatible worker; only then run a scoped controlled normal attempt with no overlapping writers. Verify terminal record, exact receipt/read-back, live status and no repeat start. Roll back by disabling the pilot before changing processes; do not reconcile old cards by fabricating receipts.

Synthetic SQLite verifies default-off, stale revision, same-revision checklist/note mutation, principal changes, unsupported legacy attempt, incomplete delivery, competing publication, transaction rollback, audit note uniqueness, restart/read-back and safe remainder. It does not prove a live report or worker-to-Pack auth chain.

## Paired boundary proof (stage 2)

The previously planned route names are now represented by a default-disabled Pack handler. No production config wires either prerequisite: `authorizeReconciliationController` (dedicated authenticated worker-role identity, never generic admin or legacy runner) and `verifyReconciliationAuthority` (trusted exact terminal record). The capability and fenced routes return 404 by default. An old or rolled-back Pack cannot accidentally invoke generic start: the adapter only calls the versioned reconciliation start path and will not fallback.

The versioned start additionally binds the signed fresh scheduler's selected slot/profile and queued revision under the same immediate transaction. The completion receipt includes a canonical intent digest so a read-back cannot be mistaken for a request with the same completion ID but different fence. Both endpoints still require the stable dedicated principal that created the ordinary-start receipt.

The isolated worker proof (in the corresponding worker branch) uses separate disposable Pack and worker SQLite files and real loopback HTTP. Point it at this checkout:
`OCW_PACK_DEV_MODULE=/absolute/server/pack-server/lib/dev.mjs node --test test/terminal-reconciliation-pack-proof.mjs`.
Its authority record and credentials are fixtures; **none proves production credential isolation**. Do not opt in or expose an HTTP endpoint until a controller-only authenticated identity exists, an immutable exact terminal-evidence store can drive the verifier independently from runners, and a verified before-launch/outbox driver handles a bounded uncertainty budget and holds definitive conflicts. No new production scopes, timers or worker scheduler changes in this branch.
