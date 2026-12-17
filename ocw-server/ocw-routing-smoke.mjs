#!/usr/bin/env node
/**
 * scripts/ocw-routing-smoke.mjs
 *
 * Smoke-тест маршрутизации моделей и исполнителей OCW (#763). Проверяет чистые функции
 * матрицы доступности, hard gate, оценки задачи, профилей角色, выбора исполнителя,
 * circuit-breaker/cooldown, shadow/canary/rollback — без Supabase и без вызовов к моделям.
 *
 * Запуск: node scripts/ocw-routing-smoke.mjs (из корня репозитория tfc-plans)
 * Выход: код 0 при всех пройденных проверках, 1 при ошибке.
 */

import {
  AVAILABILITY_STATE,
  AVAILABILITY_REASON,
  capabilityCheck,
  availabilityCheck,
  matrixEntry,
  buildMatrix,
  availableEntries,
} from './lib/availability.mjs';
import { hardGate, quotaPoolReserve } from './lib/gates.mjs';
import { assessTask, isValidCacheKey } from './lib/assessment.mjs';
import { roleQualityProfile, recommendByProfile, PROFILE_FLOORS } from './lib/profiles.mjs';
import { selectExecutor, measuredAcceptedTime } from './lib/executor-select.mjs';
import {
  createCircuit,
  recordOutcome,
  canCall,
  backoffWithJitter,
  explorationAllowed,
  fallbackChain,
} from './lib/cooldown.mjs';
import {
  deployMode,
  taskInCanary,
  gateNotBypassed,
  replayScenario,
  REPLAY_SCENARIO,
  DEPLOY_MODE,
} from './lib/shadow.mjs';
import { routeTask, ROUTING_POLICY_VERSION } from './lib/router.mjs';

let failures = 0;
const now = Date.now();

function assert(condition, message) {
  if (!condition) {
    failures++;
    console.error(`FAIL: ${message}`);
  } else {
    console.log(`ok: ${message}`);
  }
}

// ================================================================ п.1 — матрица доступности
{
  console.log('\n--- п.1 матрица доступности ---');

  // capability: visión требуется, модели нет → не способна.
  const cap1 = capabilityCheck({ model: 'm', visionRequired: true, supportsVision: false });
  assert(
    cap1.capable === false && cap1.reasons.some((r) => r.includes('модель не поддерживает visión')),
    `визион не поддерживается`,
  );

  // capability: инструмент требуется, нет → не способна.
  const cap2 = capabilityCheck({ model: 'm', toolsRequired: ['execute'], supportsTools: [] });
  assert(
    cap2.capable === false && cap2.reasons.some((r) => r.includes('инструмент "execute"')),
    `инструмент отсутствует`,
  );

  // capability: всё ok → способна.
  const cap3 = capabilityCheck({
    model: 'm',
    supportsVision: true,
    supportsTools: ['execute'],
    harnessRequired: 'h',
    supportsHarness: 'h',
  });
  assert(cap3.capable === true, `все возможности есть → capable=true`);

  // availability: квота исчерпана → quota_exhausted с TTL.
  const av1 = availabilityCheck({ model: 'm', quotaRemaining: 0, quotaLimit: 100, quotaResetsAt: now + 3600000 });
  assert(
    av1.state === AVAILABILITY_STATE.quotaExhausted && av1.reason === AVAILABILITY_REASON.quotaExhausted,
    `квота исчерпана → quota_exhausted`,
  );
  assert(av1.ttl !== null && av1.ttl > 0, `TTL квоты задан: ${av1.ttl} мс`);

  // availability: cooldown → cooldown.
  const av2 = availabilityCheck({ model: 'm', cooldownUntil: now + 60000, cooldownReason: 'ошибка 429' });
  assert(
    av2.state === AVAILABILITY_STATE.cooldown && av2.ttl > 0 && av2.ttl <= 60000,
    `cooldown → cooldown, TTL=${av2.ttl} (≤60000)`,
  );

  // availability: не свежие данные → unverified.
  const av3 = availabilityCheck({ model: 'm', fresh: false, measuredAt: now - 100000, freshnessTTL: 3600000 });
  assert(
    av3.state === AVAILABILITY_STATE.unverified && av3.reason === AVAILABILITY_REASON.staleData,
    `устаревшие данные → unverified`,
  );

  // availability: админ отключил → disabled.
  const av4 = availabilityCheck({ model: 'm', disabledByAdmin: true });
  assert(av4.state === AVAILABILITY_STATE.disabled, `отключена админом → disabled`);

  // availability: всё ок → available.
  const av5 = availabilityCheck({ model: 'm', fresh: true, quotaRemaining: 50, quotaLimit: 100 });
  assert(av5.state === AVAILABILITY_STATE.available, `всё ок → available`);

  // матричная запись: capability блокирует → unsupported, даже если available.
  const entry = matrixEntry({
    model: 'm',
    gateway: 'g',
    executor: 'e',
    taskProfile: 'code',
    capabilityInput: { model: 'm', visionRequired: true, supportsVision: false },
    availabilityInput: { model: 'm', fresh: true },
  });
  assert(entry.state === AVAILABILITY_STATE.unsupported, `capability блокирует → unsupported`);
  assert(
    entry.capability.capable === false && entry.availability.state === AVAILABILITY_STATE.available,
    `capability=false, availability=available (разделены)`,
  );

  // buildMatrix + availableEntries.
  const matrix = buildMatrix([
    {
      model: 'm1',
      gateway: 'g',
      executor: 'e1',
      taskProfile: 'code',
      capabilityInput: { model: 'm1', supportsVision: true },
      availabilityInput: { model: 'm1', fresh: true },
    },
    {
      model: 'm2',
      gateway: 'g',
      executor: 'e2',
      taskProfile: 'code',
      capabilityInput: { model: 'm2', visionRequired: true, supportsVision: false },
      availabilityInput: { model: 'm2', fresh: true },
    },
  ]);
  assert(matrix.length === 2, `матрица 2 записи`);
  const avail = availableEntries(matrix);
  assert(avail.length === 1 && avail[0].model === 'm1', `доступна только m1: ${avail.map((e) => e.model).join(',')}`);
}

// ================================================================ п.2 — hard gates
{
  console.log('\n--- п.2 hard gates ---');

  // Все ок → pass.
  const g1 = hardGate({
    model: 'm',
    taskProfile: 'code',
    credentials: true,
    network: true,
    fresh: true,
    measuredAt: now,
    quotaRemaining: 10,
    quotaLimit: 100,
  });
  assert(g1.passed === true && g1.verdict === 'pass', `все ограничения → pass`);

  // Нет кредов → fail.
  const g2 = hardGate({ model: 'm', credentials: false, network: true, fresh: true, measuredAt: now });
  assert(g2.passed === false && g2.reasons.some((r) => r.includes('нет учётных данных')), `нет кредов → fail`);

  // Нет сети → fail.
  const g3 = hardGate({ model: 'm', credentials: true, network: false, fresh: true, measuredAt: now });
  assert(g3.passed === false && g3.reasons.some((r) => r.includes('сеть до шлюза недоступна')), `нет сети → fail`);

  // Неизвестная квота → не pass (не бесконечность).
  const g4 = hardGate({
    model: 'm',
    credentials: true,
    network: true,
    fresh: true,
    measuredAt: now,
    quotaRemaining: null,
    quotaLimit: null,
  });
  assert(g4.passed === false, `неизвестная квота → не pass`);
  assert(
    g4.reasons.some((r) => r.includes('Квота неизвестна')),
    `причина: неизвестная квота`,
  );

  // Нет измерений → unverified.
  const g5 = hardGate({
    model: 'm',
    credentials: true,
    network: true,
    fresh: false,
    measuredAt: null,
    quotaRemaining: 10,
    quotaLimit: 100,
  });
  assert(g5.verdict === 'unverified', `нет измерений → unverified`);

  // Квотный пул: резерв успешен.
  const q1 = quotaPoolReserve({ poolId: 'p', total: 100, reserved: 10, used: 20, request: 5, minReserve: 5 });
  assert(
    q1.ok === true && q1.reservedAfter === 15 && q1.remaining === 65,
    `резерв квоты успешен: reservedAfter=15, remaining=65`,
  );

  // Квотный пул: недостаточно для резерва с minReserve.
  const q2 = quotaPoolReserve({ poolId: 'p', total: 100, reserved: 80, used: 15, request: 10, minReserve: 10 });
  assert(q2.ok === false, `квота не хватает с minReserve → ok=false`);
  assert(q2.reason.includes('недостаточно'), `причина: недостаточно квоты`);

  // Квотный пул: неизвестный лимит → не резервируем.
  const q3 = quotaPoolReserve({ poolId: 'p', total: null, request: 1 });
  assert(q3.ok === false && q3.reason.includes('неизвестен'), `неизвестный лимит → не резервируем`);
}

// ================================================================ п.3 — оценка задачи
{
  console.log('\n--- п.3 оценка задачи ---');

  const task = {
    id: 't1',
    project: 'ocw',
    revision: 'rev-1',
    title: 'Исправить экспорт',
    body: 'Исправить сломанный экспорт модуля',
    criteria: { complexity: 'medium', vision: false, toolUse: true, contextSize: 15000 },
    kind: 'feature',
    area: 'server',
    priority: 2,
  };
  const a = assessTask(task, { policyVersion: 'ocw-routing/v1' });
  assert(a.taskId === 't1' && a.project === 'ocw' && a.revision === 'rev-1', `поля задачи извлечены`);
  assert(a.cacheKey.startsWith('assess:') && a.cacheKey.length > 20, `кэш-ключ задан: ${a.cacheKey}`);
  assert(a.complexity === 'medium', `сложность=${a.complexity}`);
  assert(a.profile === 'code', `профиль=${a.profile}`);
  assert(a.requires.includes('tools'), `требуются инструменты`);
  assert(a.assessment.ready === true, `готова к кэшированию`);

  // Коллизия пустого ключа: без id/revision/project → ключ детерминистичен и отличается от ключа задачи с id.
  const a2 = assessTask({ title: 'x' });
  const a2b = assessTask({ title: 'x' }); // та же задача — тот же ключ (детерминизм)
  const a3 = assessTask({ title: 'x', id: 't-x' }); // с id — другой ключ
  assert(a2.cacheKey === a2b.cacheKey, `одна и та же задача → одинаковый ключ`);
  assert(a2.cacheKey !== a3.cacheKey, `задача с id и без id → разные ключи (нет коллизии пустого ключа)`);
  assert(isValidCacheKey(a.cacheKey) === true, `валидный ключ`);
  assert(isValidCacheKey('assess:') === false, `пустой ключ не валиден`);

  // Текст-ссылка → evidence link-only, не фиктивная оценка.
  const a4 = assessTask(
    { id: 't2', project: 'p', revision: 'r', body: 'https://example.com/task' },
    { policyVersion: 'v' },
  );
  assert(a4.evidenceType === 'link-only', `текст-ссылка → link-only`);
  assert(
    a4.reasons.some((r) => r.includes('только текст-ссылку')),
    `предупреждение: link-only`,
  );
}

// ================================================================ п.4 — профили角色
{
  console.log('\n--- п.4 профили角色 ---');

  const q = { q: 80, qLower: 85, components: { local: { qlocal: 80, qlocalLower: 85, n: 40 } } };
  const r = { rapi: 98, rlower: 96, n: 40 };
  const s = { s: 80 };

  // code: QlocalLower=85≥70, Rlower=96≥90 → eligible.
  const p1 = roleQualityProfile({ model: 'm', q, r, s, role: 'code' });
  assert(p1.eligible === true && p1.verdict === 'pass', `code проходит floor`);
  assert(p1.u !== null, `utility U вычислен: ${p1.u}`);

  // review: QlocalLower=70<80 → fail (отдельный низкий q).
  const qLow = { q: 70, qLower: 70, components: { local: { qlocal: 70, qlocalLower: 70, n: 40 } } };
  const p2 = roleQualityProfile({ model: 'm', q: qLow, r, s, role: 'review' });
  assert(p2.eligible === false && p2.verdict === 'fail', `review QlocalLower=70<80 → fail`);

  // Нет данных → unverified.
  const p3 = roleQualityProfile({ model: 'm', q: null, r: null, s: null, role: 'code' });
  assert(p3.verdict === 'unverified', `нет данных → unverified`);

  // research пороги как review (80/95).
  assert(
    PROFILE_FLOORS.research.qlocalLower === 80 && PROFILE_FLOORS.research.rlower === 95,
    `research пороги = review`,
  );

  // recommendByProfile: отбрасывает не прошедшие, сортирует по U.
  const candidates = [
    { model: 'm-slow', q, r, s: { s: 50 }, policyVersion: 'ocw-routing/v1' },
    { model: 'm-fast', q, r, s: { s: 95 }, policyVersion: 'ocw-routing/v1' },
    {
      model: 'm-badq',
      q: { q: 70, qLower: 70, components: { local: { qlocal: 70, qlocalLower: 70, n: 40 } } },
      r,
      s: { s: 90 },
      policyVersion: 'ocw-routing/v1',
    },
  ];
  const rec = recommendByProfile(candidates, 'lead', 'ocw-routing/v1');
  assert(rec.totalConsidered === 3, `рассмотрено 3`);
  assert(rec.recommended.length === 2, `рекомендовано 2 (m-badq отброшен на gate lead)`);
  assert(rec.recommended[0].model === 'm-fast', `лучший m-fast (U выше)`);
  assert(rec.explain.rejected.length === 1, `отклонённых 1`);
  assert(rec.explain.fallback === null, `fallback=null когда есть рекомендации`);
}

// ================================================================ п.5 — выбор исполнителя
{
  console.log('\n--- п.5 выбор исполнителя ---');

  const instances = [
    {
      id: 'i1',
      name: 'Первичный',
      role: 'primary',
      provider: 'nvidia',
      modelPolicy: null,
      maxConcurrentTasks: 2,
      currentLoad: 0,
      harnessVersion: '1',
      acceptedTimeByProfileComplexity: { code: { simple: 200, medium: 500, complex: 1500 } },
    },
    {
      id: 'i2',
      name: 'Тестовый',
      role: 'test',
      provider: 'nvidia',
      modelPolicy: null,
      maxConcurrentTasks: 1,
      currentLoad: 1,
      harnessVersion: '1',
      acceptedTimeByProfileComplexity: { code: { simple: 100 } },
    },
    {
      id: 'i3',
      name: 'Ограниченный',
      role: 'primary',
      provider: 'nvidia',
      modelPolicy: ['m-a'],
      maxConcurrentTasks: 2,
      currentLoad: 0,
      harnessVersion: '2',
    },
  ];

  const sel1 = selectExecutor(instances, { model: 'm-a', taskProfile: 'code', complexity: 'simple' });
  assert(sel1.selected !== null, `выбран исполнитель`);
  assert(sel1.selected.id === 'i1', `выбран i1 (primary, свободен, есть измерение simple=200)`);
  assert(sel1.explain.eligible.length === 2, `2 eligible (i1, i3; i2 load=1/1)`);
  assert(
    sel1.explain.rejected.some((r) => r.instance === 'i2'),
    `i2 отклонён: все слоты заняты`,
  );

  // Нет подходящих: модель не в modelPolicy.
  const sel2 = selectExecutor([instances[2]], { model: 'm-z', taskProfile: 'code', complexity: 'simple' });
  assert(sel2.selected === null && sel2.explain.eligible.length === 0, `модель не в policy → не выбран`);
  assert(
    sel2.explain.rejected.some((r) => r.reason && r.reason.includes('не в modelPolicy')),
    `причина: modelPolicy`,
  );

  // Harness version не совпадает.
  const sel3 = selectExecutor(instances, {
    model: 'm-a',
    taskProfile: 'code',
    complexity: 'simple',
    harnessVersionRequired: '3',
  });
  assert(sel3.selected === null || sel3.selected.id === 'i1', `harness не совпадает → не выбран или fallback`);
  const rejHarness = sel3.explain.rejected.filter((r) => r.reason && r.reason.includes('harness'));
  const rejIds = rejHarness.map((r) => r.instance);
  assert(rejIds.includes('i1') && rejIds.includes('i3'), `i1 и i3 отклонены по harness: ${rejIds.join(',')}`);

  // Измеренное время по сложности: разные сложности — разное время.
  assert(measuredAcceptedTime(instances[0], 'code', 'simple') === 200, `simple=200`);
  assert(measuredAcceptedTime(instances[0], 'code', 'complex') === 1500, `complex=1500`);
  assert(measuredAcceptedTime(instances[0], 'code', 'medium') === 500, `medium=500`);
  assert(measuredAcceptedTime(instances[1], 'code', 'complex') === null, `нет измерения complex для i2 → null`);
}

// ================================================================ п.6 — cooldown / circuit-breaker
{
  console.log('\n--- п.6 cooldown / circuit-breaker ---');

  let c = createCircuit('m:e');
  assert(c.state === 'closed', `начальное состояние closed`);

  // Закрытая цепь — можно звонить.
  let cc = canCall(c, now);
  assert(cc.allowed === true && cc.action === 'allow', `closed → allow`);

  // 5 подряд идущих неудач → открыть.
  let res;
  for (let i = 0; i < 5; i++) {
    res = recordOutcome(c, { ok: false, failureReason: 'timeout', now: now + i * 1000 });
    c = res.circuit;
  }
  assert(c.state === 'open', `после 5 неудач → open`);
  cc = canCall(c, now + 6000);
  assert(cc.allowed === false && cc.action === 'block', `open → block`);
  assert(cc.retryAfterMs !== null && cc.retryAfterMs > 0, `Retry-After задан`);

  // half-open: после cooldown → probe.
  cc = canCall(c, now + 70000);
  assert(cc.allowed === true && cc.action === 'probe', `после cooldown → half-open/probe`);

  // Пробный успех → closed.
  const ro = recordOutcome(c, { ok: true, now: now + 70000 });
  assert(ro.circuit.state === 'closed', `пробный успех → closed`);
  // Backoff+jitter: детерминистичен при одинаковом seed.
  const b1 = backoffWithJitter({ attempt: 0, baseMs: 100, maxMs: 1000, seed: 42 });
  const b2 = backoffWithJitter({ attempt: 0, baseMs: 100, maxMs: 1000, seed: 42 });
  assert(b1 === b2 && b1 >= 100 && b1 <= 1000, `backoff детерминистичен: ${b1}`);

  // Exploration: неизвестная модель, безопасная задача → allowed.
  const ex1 = explorationAllowed({
    model: 'м-неизвестная',
    taskProfile: 'interactive',
    complexity: 'simple',
    requires: [],
    allowExploration: true,
  });
  assert(ex1.allowed === true, `exploration безопасной задачи → allowed`);

  // Exploration: небезопасная задача (vision) → не allowed.
  const ex2 = explorationAllowed({
    model: 'м',
    taskProfile: 'interactive',
    complexity: 'simple',
    requires: ['vision'],
    allowExploration: true,
  });
  assert(ex2.allowed === false, `небезопасная задача → exploration не allowed`);

  // Fallback chain: не зацикливается (maxDepth).
  const fb = fallbackChain([{ model: 'a' }, { model: 'b' }], { index: 5, maxDepth: 3 });
  assert(fb.exhausted === true && fb.chosen === null, `максимальная глубина fallback → exhausted`);
}

// ================================================================ п.7 — shadow / canary / rollback
{
  console.log('\n--- п.7 shadow / canary / rollback ---');

  // Shadow: не применяет.
  const d1 = deployMode({ mode: DEPLOY_MODE.shadow });
  assert(d1.mode === DEPLOY_MODE.shadow && d1.share === 0, `shadow: share=0`);

  // Canary 30%.
  const d2 = deployMode({ mode: DEPLOY_MODE.canary, canaryShare: 0.3 });
  assert(d2.mode === DEPLOY_MODE.canary && Math.abs(d2.share - 0.3) < 0.001, `canary: share=0.3`);

  // Rollback.
  const d3 = deployMode({ mode: DEPLOY_MODE.rollback });
  assert(d3.mode === DEPLOY_MODE.rollback && d3.share === 0, `rollback: share=0`);

  // Live.
  const d4 = deployMode({ mode: DEPLOY_MODE.live });
  assert(d4.mode === DEPLOY_MODE.live && d4.share === 1, `live: share=1`);

  // taskInCanary: детерминистично (одна и та же задача → тот же результат).
  assert(taskInCanary('t1', 0.5) === taskInCanary('t1', 0.5), `детерминизм canary`);
  // share=0 → никогда не попадает, share=1 → всегда попадает.
  assert(taskInCanary('t1', 0) === false, `share=0 → никогда`);
  assert(taskInCanary('t1', 1) === true, `share=1 → всегда`);

  // Gate не обходится.
  const gb1 = gateNotBypassed({ mode: 'live', modelEligible: true, gateVerdict: 'pass' });
  assert(gb1.allowed === true, `gate пройден → allowed`);
  const gb2 = gateNotBypassed({ mode: 'canary', modelEligible: false, gateVerdict: 'fail' });
  assert(gb2.allowed === false, `gate не пройден → не allowed (не обходит main/приёмку)`);

  // Replay сценарии.
  const rs1 = replayScenario({ scenario: REPLAY_SCENARIO.noData, modelRating: { verdict: 'unverified', q: null } });
  assert(rs1.pass === true, `no data: unverified → pass`);
  const rs2 = replayScenario({ scenario: REPLAY_SCENARIO.noData, modelRating: { verdict: 'pass', q: null } });
  assert(rs2.pass === false, `no data: фиктивный pass → fail`);
  const rs3 = replayScenario({
    scenario: REPLAY_SCENARIO.slowFastButWrong,
    routing: { selected: { qlocalLower: 90, rLower: 96 }, requiredQualityFloor: 80, requiredReliabilityFloor: 95 },
  });
  assert(rs3.pass === true, `slow-fast-but-wrong: прошёл gate → pass`);
}

// ================================================================ сквозной routeTask
{
  console.log('\n--- сквозной routeTask ---');

  const task = {
    id: 'rt1',
    project: 'ocw',
    revision: 'r1',
    model: 'm1',
    gateway: 'g1',
    executor: 'primary',
    title: 'Задача',
    body: 'Описание',
    criteria: { complexity: 'medium', vision: false, toolUse: true, contextSize: 15000 },
    kind: 'feature',
    credentials: true,
    network: true,
    fresh: true,
    measuredAt: now,
    quotaRemaining: 50,
    quotaLimit: 100,
    concurrencyUsed: 0,
    concurrencyLimit: 2,
    supportsVision: true,
    supportsTools: ['execute'],
  };
  const instances = [
    {
      id: 'i1',
      name: 'Первичный',
      role: 'primary',
      provider: 'nvidia',
      modelPolicy: null,
      maxConcurrentTasks: 2,
      currentLoad: 0,
      harnessVersion: '1',
      acceptedTimeByProfileComplexity: { code: { medium: 700 } },
    },
  ];
  const candidates = [
    {
      model: 'm1',
      q: { q: 80, qLower: 75, components: { local: { qlocal: 80, qlocalLower: 75, n: 40 } } },
      r: { rapi: 95, rlower: 92, n: 40 },
      s: { s: 80 },
      policyVersion: 'ocw-routing/v1',
    },
  ];
  const rating = {
    q: { q: 80, qLower: 75, components: { local: { qlocal: 80, qlocalLower: 75, n: 40 } } },
    r: { rapi: 95, rlower: 92, n: 40 },
    s: { s: 80 },
  };
  const circuit = createCircuit('m1:i1');
  const quotaPool = { poolId: 'p', total: 100, reserved: 10, used: 20, request: 1, minReserve: 5 };

  const route = routeTask({ task, instances, candidates, rating, circuit, quotaPool, mode: 'shadow' });
  assert(route.allowed === false, `shadow: маршрут не применяется (allowed=false)`);
  assert(route.deploy.mode === DEPLOY_MODE.shadow, `режим shadow`);
  assert(route.explain.mode.share === 0, `shadow share=0`);

  const routeLive = routeTask({ task, instances, candidates, rating, circuit, quotaPool, mode: 'live' });
  assert(routeLive.allowed === true, `live: маршрут применяется`);
  assert(routeLive.route.allowed === true, `route.allowed=true`);
  assert(routeLive.route.executor === 'i1', `исполнитель i1`);
  assert(routeLive.policyVersion === ROUTING_POLICY_VERSION, `policyVersion=${ROUTING_POLICY_VERSION}`);

  // Воспроизводимость: одинаковые входы → одинаковый маршрут.
  const routeLive2 = routeTask({ task, instances, candidates, rating, circuit, quotaPool, mode: 'live' });
  assert(JSON.stringify(routeLive.route) === JSON.stringify(routeLive2.route), `маршрут воспроизводим`);
}

// ================================================================ итог
if (failures > 0) {
  console.error(`\n${failures} проверок не пройдено.`);
  process.exit(1);
} else {
  console.log(`\nВсе проверки маршрутизации (#763) пройдены.`);
  process.exit(0);
}
