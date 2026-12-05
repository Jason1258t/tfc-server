/** Статическая политика сложности; обоснование и источники — MODEL-TIERS.md. */
export const modelTiers = {
  S: ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'moonshotai/kimi-k3.1-pro'],
  A: ['minimaxai/minimax-m3.1-flash', 'thinkingmachines/inkling-2-small'],
  B: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
  C: ['nvidia/nemotron-3.5-bolt-e4b'],
};

/** Сначала вниз; B/C после исчерпания нижних пробуют один тир выше исходного. */
export function tierCandidates(requested) {
  const tiers = Object.keys(modelTiers);
  const index = tiers.indexOf(requested);
  if (index < 0) throw new Error('modelTier: S, A, B или C');
  const order = tiers.slice(index);
  if (index >= 2) order.push(tiers[index - 1]);
  return order.flatMap((tier) => modelTiers[tier].map((id) => ({ id, tier })));
}

/** Контрольный запрос обязателен даже для сохранённой модели: каталог не гарантирует доступ. */
export async function selectTierModel({ requested, catalog, check }) {
  const candidates = tierCandidates(requested);
  const failures = [];
  for (const candidate of candidates) {
    if (!catalog.includes(candidate.id)) {
      failures.push(`${candidate.id}: нет в каталоге`);
      continue;
    }
    const result = await check(candidate.id);
    if (result.ok) {
      const direction =
        candidate.tier === requested
          ? 'тот же тир'
          : Object.keys(modelTiers).indexOf(candidate.tier) > Object.keys(modelTiers).indexOf(requested)
            ? 'понижение'
            : 'повышение';
      return {
        ...candidate,
        requested,
        failures,
        detail: `${direction}: ${requested} → ${candidate.tier}, ${candidate.id}`,
      };
    }
    failures.push(`${candidate.id}: ${result.detail}`);
  }
  return { requested, failures, detail: `Пауза: для тира ${requested} нет доступных разрешённых моделей` };
}
