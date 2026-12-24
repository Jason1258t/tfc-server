import { isDeepStrictEqual } from 'node:util';

// Только для доверенных синхронных чтений внутри транзакции Pack.
// Источники разделены вызывающей стороной. Данные запроса и вывод модели здесь недопустимы.
export function ordinaryTerminalVerifier(readController, readWitness, allowEngineeringEffect = () => false, now = Date.now) {
  return (binding) => {
    const record = readController(binding.completionId);
    const witness = readWitness(binding.completionId);
    if (
      !Number.isSafeInteger(binding.reportId) ||
      binding.reportId < 1 ||
      !isDeepStrictEqual(record?.binding, binding) ||
      !isDeepStrictEqual(witness?.binding, binding) ||
      record.released !== true ||
      record.exclusiveTerminal !== true ||
      (witness.noIrreversibleEffect !== true &&
        !(
          witness.noIrreversibleEffect === false &&
          witness.outcome === 'success' &&
          allowEngineeringEffect(binding, witness)
        )) ||
      witness.outcome !== record.outcome ||
      typeof record.invocation !== 'string' ||
      !record.invocation.trim() ||
      record.invocation !== witness.invocation ||
      !Number.isSafeInteger(record.validUntil) ||
      record.validUntil <= now() ||
      !Number.isSafeInteger(witness.validUntil) ||
      witness.validUntil <= now()
    )
      return null;

    const terminal = { safeTerminal: true, noCompetingClaim: true };
    if (record.outcome === 'success' && witness.acceptance === 'verified' && witness.requiredDelivery === 'verified')
      return { ...terminal, kind: 'accepted', deliverySatisfied: true, reportId: binding.reportId };
    if (
      ['partial', 'failed'].includes(record.outcome) &&
      witness.safeRemainder === true &&
      witness.requiredDelivery === 'none-pending' &&
      witness.acceptance === 'incomplete'
    )
      return { ...terminal, kind: 'releasable', safeToReturn: true };
    return null;
  };
}
