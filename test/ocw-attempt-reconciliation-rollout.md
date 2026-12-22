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

## Stage 4: ordered cancellation (v2, still disabled)

An opted-in Pack composition must supply a separate explicit reconciliation-control authorizer in addition to the existing dedicated controller authorizer and terminal evidence verifier. This does not register credentials or enable any production server. V2 uses distinct versioned start and terminal mutation URLs; it never falls through to v1.

An exact v2 start enrolls its stable principal, task, claim, generation, attempt and committed revision in the same SQLite transaction as the start receipt. The controller may arm exactly one sealed completion intent, for a short server-clock window; readbacks do not renew it. Revocation writes an irrevocable tombstone for the exact prior enrollment under that same Pack write lock. Terminal status/receipt and revoke are ordered by Pack, not by client clock: revocation first prevents status mutation; terminal commit first returns the already committed historical receipt to stop without claiming that the stop won. Missing/expired enrollment, stale identity and changed card or evidence fail closed, and all later retries use the original exact sealed fence.

A delayed client stop is not authoritative until Pack durably acknowledges revoke. On lost/unavailable revoke, the controller retains a no-send stopping state and can read back or retry the same exact revoke; it must not claim stopped. Other terminal sources must remain unable to authorize this claim through legacy paths. The current binary preserves v2 enrollments when that composition is turned off, so v1 cannot mutate those formerly v2 claims. Before rolling back to a binary predating this guard, disable the separately scoped auth and drain or revoke outstanding v2 enrollments; do not bind the v2 credential to any old v1 autoroute. This proof does not authorize or implement host stop/claim integration.

Do not prune guard and immutable terminal receipts while a client can replay/read back. This is a bounded canary protocol and does not provide a global permit table or cleanup job. Preserve human corrections and investigate unknown external side effects separately.

## Однокарточная приемка доказанного сбоя

Отдельный вход Pack выключен по умолчанию. `DEV_RECONCILIATION_SCOPE_FILE` зарезервирован для одного изолированного прогона и требует обычного локального хранилища Dev Pack: запуск с `OCW_PROXY_BASE` не допускается. Файл принадлежит пользователю Pack, обычный файл с правами `0600`; время действия не больше 30 минут. Область включает точные `devId, project, queueId, generation, attempt, claimIdentity, baseRev, executorId, profileId`. Вне области ключ не разрешает даже запуск или чтение другой карточки.

В файле указываются `scope`, `expiresAt` (Unix мс), `controllerSha256`, `verifierSha256` и идентичность штатного публикатора `ordinaryPublisherId` / `ordinaryPublisherName`. В обоих процессах передается только свой отдельный секрет `tfcr_<43 base64url>` в `X-TFC-Reconciliation-Authorization: Bearer …`; в настройке Pack сохраняется SHA-256 строки с префиксом `tfcr_`, без слова Bearer. Эти секреты нельзя использовать с общим `Authorization`, пересылать в прокси, журналировать или предоставлять раннеру. Установку запускают только после независимой проверки прямого ingress, доступа к файлам и отдельной личности проверяющего.

- Штатный снимок должен быть свежим, принадлежать заданному публикатору и не содержать карточку или очередь в активных слотах/ожидании. Перед финализацией нужен снимок строго новее отметки текущего состояния карточки. Это только запрет при видимом конфликте или неясной свежести: ограниченный снимок панели сам по себе не доказывает отсутствия попытки. Он не переписывается. Настроенная карточка от одного запуска зарезервирована от обычных `start` и `claim`; статус, поколение, ревизия и отсутствие аренды проверяются в транзакции. Для боевого включения требуется отдельный проверенный маршрут точной эксклюзивности запуска и жизненного цикла процесса; снимок панели не может его заменить.
- Модель, отчет раннера, неожиданный статус и отсутствие логов не подтверждают отсутствие действия. Только независимый проверяющий, установивший по привязке что процесс завершился с ошибкой и не оставил эффекта, может отправить `POST /dev/tasks/:id/reconciliation-release-proof` с полями `devId, claimIdentity, queueId, generation, attempt, baseRev, completionId, fence, kind`. Здесь `baseRev` получен из подтверждения запуска; `kind` строго `definitive-failure-confirmed-no-effect`. Контроллер передает точный неизменяемый `completionId` по защищенному каналу, не получая секрет проверяющего. Первая запись неизменяема; точный повтор возвращает успех.
- Переход `doing → todo` и квитанция сохраняются вместе. Повтор старой квитанции не меняет новую постановку. Если изменились назначение, ревизия, ограждение, текущий исполнитель либо доказательство неизвестно, переход не производится. Отзыв блокирует финализацию и сам по себе не возвращает задачу в `todo`.
- Сначала остановить прием новых заданий этим контроллером, проверить квитанцию либо подтвердить отзыв точной попытки. Только затем отключить вход и сохранить базы квитанций и доказательств. Отключение, истечение срока или перезапуск не чистят доказательства и не выдают право на повторный запуск. Установка реальных идентичностей и подключение хостового наблюдателя и независимого проверяющего не являются частью одиночного HTTP-теста Pack.

Истечение срока закрывает вход, но не снимает резерв, даже если отдельно выданный запуск не состоялся или уже завершился. Это предохраняет от автоматического перезапуска при неизвестном состоянии. Перед снятием настройки оператор отдельно сверяет отсутствие допуска либо точную конечную квитанцию и отсутствие живого процесса; неизвестный результат оставляет карточку под резервом. Для сверки ранее выданного допуска можно восстановить доступ только к тому же точному подтверждению, без смены claim, поколения или доказательства. Снятие настройки само по себе не меняет карточку и не ставит её в очередь. Допускается только один канонический пишущий процесс Pack; одновременная работа старого Pack без ограждения недопустима.

### Обычный опрос очереди

До включения области штатный воркер уже должен использовать точный запрос `GET /dev/tasks?status=queued&order=queue&ocwQueuePoll=1`. При включённой области зарезервированная карточка пропускается только для ключа с совпадающими идентификатором и именем публикатора; разные ключи с одним именем не совпадают. Обычный список, фильтры, прямая карточка и интерфейс оператора не меняются. Маркер сам по себе не даёт прав, а повтор параметров и лишний параметр отклоняются для настроенного публикатора. При выключенной области старый и отмеченный запросы возвращают обычную очередь. При истёкшей области карточка по-прежнему зарезервирована до сверки.

Пауза исполнения не останавливает опрос очереди. Перед постановкой карточки проверьте, что через фактический ingress отмеченный запрос настроенного публикатора проходит с правильным ключом, а запрос с добавочным параметром получает отказ; эти проверки не меняют данные. Также проверьте, что у обычного воркера и в его свежем снимке нет локальной записи для этой карточки. Если другой штатный опрос всё ещё может её забрать или обнаружена старая запись, не запускайте пробную единицу. Снимок с конкурирующей записью остаётся основанием отказа даже после включения фильтра.

## Ordinary terminal policy (source only)

The unwired ordinaryTerminalVerifier consumes two trusted synchronous readers under the same transaction. The controller must certify release and exclusive terminal state (including no pending retry, resume or other claim). An independent observer must bind the same invocation, outcome, report and full admission/fence, positively exclude irreversible effects and certify acceptance and required delivery for success. Partial and failed require confirmed safe remainder, incomplete acceptance and no pending delivery. Cancellation, expired evidence or uncertainty hold. The fixture uses separate in-memory maps for these inputs and real SQLite for task state and receipts. It does not establish independent credentials, durable observer ingestion or production authority. Never populate both readers from runner output.

## Signed evidence storage

Open the optional ordinary evidence ledger against the same local dev.db, with distinct pinned Ed25519 public keys. Each signer signs the exact UTF-8 JSON envelope containing protocol `ocw-ordinary-v1`, source (controller or witness) and record. The record carries the full policy binding, invocation UUID, issuedAt and validUntil in milliseconds (maximum lifetime 45 seconds). A completion, invocation and claim each admit one immutable statement per role. Conflict requires manual review. Pack rechecks both signatures and expiry during its immediate transaction. Keep both signing capabilities away from the runner. Key separation proves provenance only if custody and the observed facts are independently established. No route, boot registration or automatic key provisioning is included.

## Exclusive admission for isolated local review

With explicit ordinaryLaunchControl and ordered authorization, Pack advertises v3 for the ordinary-local-code-v1 FreeLLMAPI lane only. No server boot option enables it. A dedicated exclusive start atomically binds the invocation UUID, principal, task and accepted start receipt. All participating schedulers must use this Pack database. A start receipt alone never grants execution. Only the single successful reconcile-launch POST with the bound invocation may start the editor. It rechecks current assignment before consuming the grant. An ambiguous launch reply requires a hold. Never reissue based on receipt readback.

The shared reservation survives restart and requeue. Start and claim paths check the database even on connections opened before enrollment. An unused grant can be revoked. After consumption, revocation prevents settlement but cannot prove process termination. The internal ledger can release a revoked grant only with both independent, valid terminal statements for this exact invocation. A committed terminal receipt releases the grant in the same transaction. Missing or expired evidence leaves a hold for manual investigation. This protocol does not fence previous binaries, independent Pack databases or an executor outside the protocol.

Both admission checks require the exact attempt number. Competing executor slots, inconsistent current or provider views and waiting entries veto a grant. Terminal verification also rejects a still-active view. Both signed statements must be issued at or after grant consumption. Clock skew may hold the task and must never extend authorization.

## Local checklist approval

The isolated adapter may open openOrdinaryCheck with a trusted operator ID, controller principal, distinct controller and witness public keys, branch and one exact criterion. Supply the authenticated operator and independently expected binding separately from the signed approval. The witness signs the complete scope including the source commit, report ID, artifact digest, invocation, current start receipt, item number, criterion and millisecond issuance and expiry. Lifetime is at most ten seconds.

An immediate SQLite transaction verifies the signature, consumed launch, live owner, revision, generation, branch, absence of leases, control state, latest report since launch and sole pending item. The normal checklist operation and unique claim and invocation receipt commit together. A lost response requires inspection of the saved receipt and current item. Never reapply a previous approval after an operator clears the item. Existing human edits remain possible. This internal adapter adds no server route or authorization grant.

## Signed evidence transport

Only an isolated v3 controller with both authorization checks and explicitly pinned distinct Ed25519 public keys advertises `evidence: signed-pair-v1`. The built-in verifier and an external verification callback are mutually exclusive. Production does not supply these keys. The controller relays each signed envelope unchanged to `POST tasks/{id}/reconciliation-evidence`. The source selects a pinned verification key, never a caller-provided key. The server checks the current receipt, consumed invocation, principal, fence, latest report since launch and unarmed control inside one immediate transaction. One statement yields no proof. A matching pair returns the earlier deadline. An inconsistent second statement rolls back. Exact replay cannot extend the deadline. Publication cannot change task status. Terminal reconciliation checks the ledger again.

## Operator approval in the isolated signed profile

Supplying ordinaryCheckPolicy with the two public keys before launch pins one queue attempt, invocation, project, revision, branch, controller, operator, criterion, source commit and expected artifact digest in dev.db. Only the designated authenticated administrator can POST the witness ticket to tasks/{id}/reconciliation-check. Request fields cannot select a different policy. The operation marks one item and records the signed receipt. It never sets the task status.

Once this database uses pinned acceptance, unpinned pairs cannot authorize a terminal transition. Reopening without the operator route retains the pin. A successful pair requires the current sole completed item, a matching operator receipt and witness signature, and the same artifact and report in the terminal evidence. Production supplies no policy.

Any later checklist edit invalidates the operator receipt for terminal acceptance, including undo followed by a new mark. The invalidation survives process restart.

The terminal transaction refuses a legacy verification callback once a policy exists, including on connections opened before enrollment.

For an edit whose final bytes are unknown before dispatch, the isolated policy may pin an operator public key instead of an expected digest. The key must differ from both evidence keys. The designated authenticated operator countersigns the full witness scope, including the actual report and artifact digest, under the ordinary-operator-v1 domain with operator ID, controller principal and branch. Pack verifies both signatures in the checklist transaction and stores the countersignature under the same claim. Terminal acceptance checks the saved signature again and compares the artifact bytes with the signed digest. Fixed-digest policies reject this alternative input.

For a pinned partial result or definitive local failure the witness signs the sole outstanding item number, its exact text and the reason (handoff or local-validation-failed). The branch must match, the item must remain open and there must be no acceptance receipt. The actual artifact must start from the pinned commit and hash to the latest report observed before signing. An artifact equal to the preapproved success digest cannot authorize a return to todo. These checks run when the pair is assembled and inside terminal reconciliation.

Where the result is unknown in advance, returning an incomplete attempt also requires the pinned operator to countersign ordinary-remainder-v1 over the complete terminal binding, invocation, commit, actual digest, outcome, remaining criterion, reason and validity window. An approval of success cannot authorize this transition.

## Addressed admission with signed evidence

Require the dedicated controller's v3 capability with admittedLaunch=invocation-v1,
signed-pair-v1 and consume-once-v1 before requesting this mode. Use the same
invocation UUID in start-admitted and admitted-receipt for freellmapi /
ordinary-local-code-v1. Neither response grants execution. Serialize the single
reconcile-launch call (claimIdentity, invocation) with pause and dispatch.
On the OCW → Pack hop only, OCW also supplies the fresh snapshot's stateVersion
and expiresAt (publishedAt + 15000 ms). The version must match start-admitted.
A Worker test adapter that bypasses OCW must provide both fields on consume
and establish the independent reservation before calling start-admitted.
Never execute after an ambiguous response. Use reconciliation-evidence and
ordered completion as above. The admission and launch reservation share a
transaction. The terminal transaction still requires independent synchronous
exclusion through commit. Without it retain doing. This opt-in composition
does not install a controller or switch production routes.


For addressed v3, Pack calls verifyAdmissionExclusion synchronously inside
each immediate transaction. The frozen binding contains phase (start or
consume), principal, start (frozen receipt), invocation, admissionDigest and
stateVersion. The trusted local source must independently validate the exact
assignment and hold the queue lock through commit. Only then return
`{ binding, exclusive: true, validUntil }` with the original binding object
and a future Unix timestamp in milliseconds at most 15 seconds away.
The object identity prevents replay of a previous callback result. It cannot
replace the source's check of its own lease. A boolean, an asynchronous
answer or a stale result fails closed. Receipt lookup grants no execution.
For terminal reconciliation (no phase), keep the strict boolean contract.

The #1096 direct-ordinary fixture must model the two launch phases separately
from completion. Use a test-only source tied to its queue, claim, invocation
and generation. Keep the Worker-facing HTTP payload unchanged. Verify the
default, v3 and v3-lost smoke modes after combining the branches.
