import { engineeringCheck, engineeringCheckWindowMs, evidencePayloadLimit, validEngineeringTerminal } from './engineering-scope.mjs';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { readHistoricalAuthorityPair } from './historical-authority-pair.mjs';
import { canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { validateAuthorityRequest } from './verified-consume-receipt.mjs';
import { admissionDigest } from './task-admission.mjs';
import { reconciliationIntentDigest } from './attempt-reconciliation.mjs';
import { verifyEngineeringAcceptedRecovery } from './engineering-accepted-recovery.mjs';
const hash = (x) => createHash('sha256').update(x).digest('hex');
const pos = (x) => Number.isSafeInteger(x) && x > 0;
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const deny = () => {
  throw new HttpError(409, 'Историческое завершение не подтверждено');
};

// Только чтение фактов. Право освобождения проверяет Root.
export function readAuthorityClosureReceipt(db, id, kind, body, who) {
  if (
    who?.via !== 'key' ||
    who.role !== 'authority' ||
    typeof who.id !== 'string' ||
    !/^authority:[a-z0-9-]{1,48}$/.test(who.id)
  )
    throw new HttpError(403, 'Нужна отдельная идентичность чтения квитанций');
  if (!['stopped', 'terminal', 'unused'].includes(kind)) throw new HttpError(422, 'Вид квитанции не поддерживается');
  if (!body || Object.keys(body).sort().join(',') !== 'completionId,request,schema' || !uuid(body.completionId))
    throw new HttpError(400, 'Неверная привязка завершения');
  const request = validateAuthorityRequest({ schema: body.schema, request: body.request });
  db.exec('savepoint authority_closure_read');
  try {
    const historical = readHistoricalAuthorityPair(db, id, request.claimIdentity, request.invocation, who.id, {
      terminal: kind === 'terminal',
      unused: kind === 'unused',
    });
    const { launch, admission, control, start, scope, owner, proofs, terminalBinding } = historical;
    if (admissionDigest(id, request, { exclusive: true, pairOwner: owner }) !== admission.digest) deny();
    const terminal = db
      .prepare('select * from worker_reconcile_receipt where task_id=? and start_identity=?')
      .get(id, request.claimIdentity);
    if (kind === 'unused') {
      // До consume нет отдельного завершения. Привязка к уже подписанному invocation исключает произвольный ID.
      if (
        body.completionId !== request.invocation ||
        !pos(control.revoked_at) ||
        terminal ||
        control.completion_id !== null ||
        control.intent_digest !== null ||
        control.expires_at !== null ||
        db.prepare('select 1 from ordinary_evidence where claim=?').get(request.claimIdentity)
      )
        deny();
      return receipt({
        pair: proofs,
        kind,
        revokedAt: control.revoked_at,
        claimDigest: control.claim_digest,
      });
    }
    const recovery = kind==='terminal' && scope.length===19 && pos(control.revoked_at) &&
      db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_engineering_accepted_recovery'").get()
      ? db.prepare('select * from ordinary_engineering_accepted_recovery where claim=?').get(request.claimIdentity) : null;
    if (
      kind === 'stopped'
        ? launch.closed !== 'stopped' || !pos(control.revoked_at) || terminal
        : launch.closed !== 'committed' || (control.revoked_at !== null && !recovery) || !terminal
    )
      deny();
    const rows = db.prepare('select * from ordinary_evidence where claim=?').all(request.claimIdentity);
    if (rows.length !== 2) deny();
    const records = {},
      evidence = [];
    for (const [role, index] of [
      ['controller', 15],
      ['witness', 16],
    ]) {
      const row = rows.find((x) => x.role === role);
      if (
        !row ||
        row.completion !== body.completionId ||
        row.invocation !== request.invocation ||
        typeof row.payload !== 'string' ||
        Buffer.byteLength(row.payload) > evidencePayloadLimit(scope.length === 19 && scope[18], role) ||
        !(row.signature instanceof Uint8Array) ||
        row.signature.length !== 64
      )
        deny();
      const key = createPublicKey({ key: Buffer.from(scope[index], 'base64'), type: 'spki', format: 'der' });
      if (!verify(null, Buffer.from(row.payload), key, row.signature)) deny();
      const { protocol, source, record } = JSON.parse(row.payload);
      if (
        protocol !== 'ocw-ordinary-v1' ||
        source !== role ||
        !record ||
        record.invocation !== request.invocation ||
        !pos(record.issuedAt) ||
        record.issuedAt < launch.consumed ||
        record.issuedAt > Date.now() ||
        !pos(record.validUntil) ||
        record.validUntil <= record.issuedAt ||
        record.validUntil - record.issuedAt > 45000
      )
        deny();
      const b = record.binding;
      if (
        !b ||
        Object.keys(b).sort().join(',') !== 'completionId,fence,principal,reportId,start' ||
        b.principal !== scope[1] ||
        b.completionId !== body.completionId ||
        !isDeepStrictEqual(b.start, start) ||
        typeof b.fence !== 'string' ||
        !/^[a-f0-9]{64}$/.test(b.fence) ||
        !pos(b.reportId)
      )
        deny();
      records[role] = record;
      evidence.push({
        source: role,
        payload: row.payload,
        signature: Buffer.from(row.signature).toString('base64'),
      });
    }
    const controller = records.controller,
      witness = records.witness,
      binding = controller.binding;
    if (
      !isDeepStrictEqual(binding, witness.binding) ||
      controller.released !== true ||
      controller.exclusiveTerminal !== true ||
      (scope.length === 19 ? !validEngineeringTerminal(witness, scope[18]) : witness.noIrreversibleEffect !== true) ||
      controller.outcome !== witness.outcome
    )
      deny();
    const accepted =
      controller.outcome === 'success' && witness.acceptance === 'verified' && witness.requiredDelivery === 'verified';
    const releasable =
      ['partial', 'failed'].includes(controller.outcome) &&
      witness.safeRemainder === true &&
      witness.requiredDelivery === 'none-pending' &&
      witness.acceptance === 'incomplete';
    if ((!accepted && !releasable) || (scope.length === 19 && kind === 'stopped' && !releasable)) deny();
    // Engineering effect release also proves the separately approved ticket after restart.
    if (scope.length === 19 && accepted) {
      const row = db
        .prepare('select * from ordinary_check_receipt where claim=? and invocation=? and task_id=?')
        .get(start.claimIdentity, request.invocation, id);
      const operator = db
        .prepare('select signature from ordinary_operator_signature where claim=?')
        .get(start.claimIdentity);
      if (!row || row.operator !== scope[2] || !operator) deny();
      const effectKey = createPublicKey({
        key: Buffer.from(scope[16], 'base64'),
        type: 'spki',
        format: 'der',
      });
      const operatorKey = createPublicKey({
        key: Buffer.from(scope[14], 'base64'),
        type: 'spki',
        format: 'der',
      });
      const ticket = JSON.parse(row.payload);
      const { issuedAt, validUntil, ...acceptedCheck } = ticket;
      const signature = Buffer.from(operator.signature, 'base64');
      if (
        !pos(issuedAt) ||
        !pos(validUntil) ||
        row.recorded_at < issuedAt ||
        row.recorded_at >= validUntil ||
        row.recorded_at > witness.issuedAt ||
        validUntil - issuedAt > engineeringCheckWindowMs ||
        acceptedCheck.protocol !== engineeringCheck ||
        acceptedCheck.reportId !== binding.reportId ||
        acceptedCheck.invocation !== request.invocation ||
        !isDeepStrictEqual(acceptedCheck.receipt, start) ||
        !isDeepStrictEqual(acceptedCheck, witness.acceptedCheck) ||
        !verify(null, Buffer.from(row.payload), effectKey, row.signature) ||
        signature.length !== 64 ||
        signature.toString('base64') !== operator.signature ||
        !verify(
          null,
          Buffer.from(JSON.stringify(['ordinary-operator-v1', scope[2], scope[1], scope[5], ticket])),
          operatorKey,
          signature,
        )
      )
        deny();
    }

    const intent = {
      claimIdentity: start.claimIdentity,
      queueId: start.queueId,
      generation: start.generation,
      attempt: start.attempt,
      baseRev: start.committedRev,
      completionId: body.completionId,
      fence: binding.fence,
    };
    const intentDigest = reconciliationIntentDigest(id, intent);
    if (
      control.completion_id !== null &&
      (control.completion_id !== body.completionId || control.intent_digest !== intentDigest)
    )
      deny();
    const report = db
      .prepare("select 1 from notes where id=? and task_id=? and kind='report' and created_at>=?")
      .get(binding.reportId, id, launch.consumed);
    if (!report) deny();
    if (
      kind === 'terminal' &&
      (control.completion_id !== body.completionId ||
        terminal.principal !== scope[1] ||
        terminal.completion_id !== body.completionId ||
        terminal.payload_digest !== intentDigest ||
        terminal.payload_digest !== control.intent_digest ||
        terminal.status !== (accepted ? 'review' : 'todo') ||
        !pos(terminal.committed_rev) ||
        terminal.committed_rev <= start.committedRev ||
        !pos(terminal.recorded_at) ||
        terminal.recorded_at < launch.consumed ||
        terminalBinding.completionId !== body.completionId ||
        terminalBinding.fence !== binding.fence)
    )
      deny();
    const proof = { pair: proofs, evidence };
    if (recovery) {
      if (!accepted || kind!=='terminal' || scope.length!==19 || recovery.claim!==start.claimIdentity ||
          recovery.completion!==binding.completionId || recovery.task_id!==id || recovery.revoked_at!==control.revoked_at ||
          recovery.recorded_at!==terminal.recorded_at ||
          [controller,witness].some(r=>r.issuedAt>control.revoked_at || r.validUntil<=control.revoked_at)) deny();
      const operatorKey=createPublicKey({key:Buffer.from(scope[14],'base64'),type:'spki',format:'der'});
      const effectKey=createPublicKey({key:Buffer.from(scope[16],'base64'),type:'spki',format:'der'});
      verifyEngineeringAcceptedRecovery({scope:JSON.parse(recovery.scope),operatorSignature:recovery.operator_signature,
        effectSignature:recovery.effect_signature},{operatorKey,effectKey,binding,witness,engineeringScope:scope[18],
        control,at:recovery.recorded_at});
      proof.acceptedRecovery=recovery;
    }
    if (
      kind === 'stopped' &&
      scope.length === 19 &&
      db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_engineering_stopped_return'").get()
    ) {
      const returned = db
        .prepare('select * from ordinary_engineering_stopped_return where claim=?')
        .get(start.claimIdentity);
      // Older closed stops had no canonical return audit. Preserve their historical
      // receipt bytes; a new closure binds its immutable exact return record.
      if (returned) {
        if (
          returned.completion !== binding.completionId ||
          returned.task_id !== id ||
          returned.from_rev !== start.committedRev ||
          returned.to_rev !== start.committedRev + 1 ||
          returned.generation !== start.generation ||
          returned.report_id !== binding.reportId ||
          !pos(returned.recorded_at) ||
          returned.recorded_at < launch.consumed
        )
          deny();
        const operatorKey = createPublicKey({ key: Buffer.from(scope[14], 'base64'), type: 'spki', format: 'der' });
        const remainderSignature = Buffer.from(witness.remainderSignature ?? '', 'base64');
        const remainder = {
          protocol: 'ordinary-remainder-v1',
          engineeringScope: scope[18],
          binding: witness.binding,
          invocation: witness.invocation,
          commit: scope[11],
          artifact: hash(JSON.stringify(witness.artifact)),
          outcome: witness.outcome,
          remainder: witness.remainder,
          issuedAt: witness.issuedAt,
          validUntil: witness.validUntil,
        };
        if (
          returned.recorded_at < Math.max(controller.issuedAt, witness.issuedAt) ||
          witness.artifact?.sourceCommit !== scope[11] ||
          !Array.isArray(witness.artifact.changes) ||
          !isDeepStrictEqual(witness.remainder, {
            num: 1,
            criterion: scope[13],
            reason: witness.outcome === 'partial' ? 'handoff' : 'local-validation-failed',
          }) ||
          remainderSignature.length !== 64 ||
          remainderSignature.toString('base64') !== witness.remainderSignature ||
          !verify(
            null,
            Buffer.from(JSON.stringify(['ordinary-operator-v1', scope[2], scope[1], scope[5], remainder])),
            operatorKey,
            remainderSignature,
          )
        )
          deny();
        proof.stoppedReturn = returned;
      }
    }
    return receipt(proof);
    function receipt(proof) {
      const result = {
        schema: 1,
        kind,
        taskId: start.devId,
        startReceipt: start,
        verifiedRequest: { ...request },
        stateVersion: admission.state_version,
        completionId: body.completionId,
        controllerSpkiDerBase64: scope[15],
        controllerSpkiSha256: hash(Buffer.from(scope[15], 'base64')),
        closureProofSha256: hash(canonicalReceiptJson(proof)),
        terminalReceipt: terminal
          ? {
              schema: 1,
              devId: id,
              completionId: terminal.completion_id,
              intentDigest: terminal.payload_digest,
              committedRev: terminal.committed_rev,
              status: terminal.status,
              recordedAt: terminal.recorded_at,
            }
          : null,
      };
      return { ...result, closureReceiptSha256: hash(canonicalReceiptJson(result)) };
    }
  } catch {
    deny();
  } finally {
    db.exec('release authority_closure_read');
  }
}
