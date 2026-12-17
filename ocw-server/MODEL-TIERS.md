# Модель рейтингов Q/R/S с доверием и свежестью (OCW, задача #675)

Документация контракта расчёта и применения рейтингов моделей OpenCode Worker. Реализовано в
`server/ocw-server/lib/ratings.mjs`, `server/ocw-server/lib/eligibility.mjs`,
`server/ocw-server/lib/quality.mjs` и эндпоинтах `GET /ratings/*`, `GET /eligibility/:model?role=`.
Источник требований — doc:118, задача #675, контракт приёма #761, решение о допуске #763.

## 1. Назначение и версия policy

Рейтинг используется для **реального допуска** модели к роли (не только для отображения):
hard gates на пригодность и назначение модели выполняются по рейтингу (#763). Субъективный tier
не заменяет измерения: модель без измерений не получает фиктивную сводку и не допускается.

Версия policy — строка `policyVersion`, по умолчанию **`ocw-rating/v1`**. Вся модель версионирована:
все функции расчёта принимают `policyVersion` и включают его в вывод, и одинаковые входы с одинаковым
`policyVersion` дают одинаковый результат (воспроизводимость вывода по версии policy). Смена `policyVersion`
меняет контракт расчёта, а не пересчитывает старые снимки retroactivly.

## 2. Компоненты рейтинга

### Q — качество

`Q(r) = 0.7 · Qlocal + 0.3 · Qexternal` с явной coverage (doc:118, «Качество модели»).

- `Qlocal` — средневзвешенная оценка по локальным кейсам (caseScore ∈ [0,1], вес кейса); unverified
  обязательного критерия не считается успехом. `QlocalLower` — нижняя граница доверительного интервала
  (Wilson 95% CI для бинарных исходов, bootstrap для рубрик).
- `Qexternal` — только из сопоставимых внешних evidence (точная модель + harness + dataset + source).
  Несопоставимые метрики не усредняются.
- Если одного из источников нет, веса присутствующих нормируются (доля нормируется по фактическому
  присутствию, а не по сумме весов 1.0).
- **Неизвестное ≠ нулю/100**: отсутствующий компонент → `null`, а не `0`/`100`.

### R — надёжность (стабильность)

По физическим API-вызовам модели (doc:118, «Стабильность и скорость как рейтинги»).

- `Rapi = 100 · успешные физические вызовы / валидные физические вызовы`.
- `Rlower` — Wilson 95% lower bound по физическим вызовам при `n ≥ 30`; при `n < 30` → `null`.
- 429, 5xx, timeout, disconnect — неудачи. 401, `invalidKey`, `quotaExhausted` — состояние
  endpoint/config, не считаются в `Rapi` (остаются в operational success rate отдельно).
- `coverage` — доля валидных вызовов от всех.

### S — скорость

`S(r) = 0.4 · L + 0.3 · T + 0.3 · D` по фиксированным good/bad **anchors** профиля (doc:118),
а не по текущему min/max каталога.

- `L` — first-answer latency (lower-is-better), `T` — endToEndTPS (higher-is-better),
  `D` — прогноз времени до принятого результата (lower-is-better).
- Нормализация lower-is-better: `100 · clamp((bad − x)/(bad − good), 0, 1)`.
  Нормализация higher-is-better: `100 · clamp((x − bad)/(good − bad), 0, 1)`.
- latency/d передаются в мс;anchors firstAnswer/d заданы в секундах — приводятся к секундам.
- Без данных компонент отсутствует (`null`); веса нормируются по присутствующим, coverage снижается.
  Например, без `D`: `S = (0.4·L + 0.3·T) / 0.7`.

### Volume — объём и эффективность

Нормированный скор 0-100 из наличия и величины метрик (calls, sessions, attempts, tokensIn/Out,
durationMs) с фиксированными порогами (caps). Нет данных — `null`, не 0. Стоимость `cost` — сумма токенов.

## 3. Статусы компонентов и сводки

Каждый компонент и сводная оценка имеют один из статусов:

- **measured** — достаточно данных, измерение подтверждено (для R: `n ≥ 30`).
- **provisional** — есть данные, но недостаточно для подтверждённого статуса (для R: `10 ≤ n < 30`;
  для S: не все компоненты присутствуют).
- **insufficient** — недостаточно данных (для R: `n < 10`; нет компонентов вообще).
- **stale** — истёк TTL свежести (`validUntil` прошёл, либо `freshness.stale`).

**Неизвестное ≠ нулю/100**: отсутствующий компонент в сводке → `null`, а не `0`/`100`. Модель с
недостаточными или устаревшими данными не получает фиктивную сводку (статус `insufficient`/`stale`,
компоненты `null`).

## 4. Доверие (confidence) и покрытие (coverage)

- `confidence`: `high` — все компоненты `measured` и свежи и достаточно вызовов (`n ≥ 30`);
  `medium` — присутствует ≥ 2 компонента и данные свежие; иначе `low`.
- `coverage` — доля наличия компонентов данных (0..1), хранится в снимке (`an_rating_snapshots.coverage`).

## 5. Профили пригодности и quality/reliability gates

Гate берёт нижнюю границу локальной оценки `QlocalLower` и `Rlower` (doc:118, «Матрица и назначение»):

| Роль     | QlocalLower ≥ | Rlower ≥ | Назначение                     |
| -------- | ------------- | -------- | ------------------------------ |
| `code`   | 70            | 90       | обычное автономное выполнение  |
| `lead`   | 80            | 95       | сложное/ведущее выполнение     |
| `review` | 80            | 95       | ревью/подтверждение результата |

- Если данных нет (`QlocalLower = null` или `Rlower = null`) — вердикт **`unverified`**, не `fail`;
  модель не допускается к роли.
- Оба компонента есть и пороги соблюдены — вердикт **`pass`**, модель допускается.
- Иначе — вердикт **`fail`**.

Гates проверяются при выдаче/claim задачи (#759 обязателен). Модель с `unverified` не рекомендуется.

## 6. U-скора рекомендаций

Среди моделей, прошедших gate роли, вычисляется U-скор и модели сортируются по убыванию U:

| Роль              | Формула                                              |
| ----------------- | ---------------------------------------------------- |
| `code`            | `Ucode   = 0.60 · Q + 0.25 · Rlower + 0.15 · S`      |
| `interactive`     | `Uinteractive = 0.50 · Q + 0.20 · Rlower + 0.30 · S` |
| `review` / `lead` | `Ureview = 0.75 · Q + 0.20 · Rlower + 0.05 · S`      |

- `Q` — сводное combined.q (или `qlocal.qlocal` при отсутствии combined).
- `Rlower` — из компонента R; `S` — `s.s`.
- Отсутствующий обязательный компонент (`Q`/`Rlower`/`S` = `null`) — модель не нормируется в 100
  и не попадает в рекомендации.

## 7. Отрицательные сценарии

- Недостаточные данные (`n` ниже порога, нет измерений) → статус `insufficient`, компоненты `null`,
  вердикт `unverified`, модель не допускается и не рекомендуется.
- Устаревшие данные (истёк `validUntil`, `freshness.stale`) → статус `stale`, компоненты `null` в
  сводке, модель не считается актуальной.
- Нет фиктивной сводки: при недостаточных/устаревших данных компоненты остаются `null`, никогда не
  заполняются `0` или `100` подобием данных.
- Неизвестная роль — gate не определён, вердикт `unverified`.

## 8. Хранение

Снимки версий рейтингов хранятся в таблице `analytics.an_rating_snapshots` (миграция `007_analytics_rating_views.sql`)
с безопасным клиентским представлением `analytics.v_rating_snapshots_by_project` (только своего `project`,
RLS, без сырых событий других проектов). Поля: `snapshot_id`, `project`, `model`, `endpoint`, `profile`,
`policy_version`, `q`, `r`, `s`, `volume`, `confidence`, `coverage`, `status`, `measured_at`,
`valid_until`, `created_at`.

## 9. Эндпоинты (HTTP, OCW сервер)

- `GET /ratings/summary` — список снимков рейтингов Q/R/S (фильтры: `project`, `model`, `endpoint`,
  `profile`, `policy_version`, `limit`, `offset`, `cursor`).
- `GET /ratings/model/:model` — последний снимок рейтинга по модели.
- `GET /ratings/endpoint/:endpoint` — последний снимок рейтинга по эндпоинту.
- `GET /ratings/profile` — последний снимок рейтинга по профилю (`?profile=`).
- `GET /ratings/policy-version` — текущая версия policy рейтинга (из Supabase или константа по
  умолчанию `ocw-rating/v1`).
- `GET /eligibility/:model?role=` — профиль пригодности модели к роли (`?role=code\|lead\|review`,
  по умолчанию `code`); без данных — `unverified`, не 404.

Ответы — JSON, ошибка — `{ error, code }`. При недоступности аналитики — `503 { code: 'SOURCE_UNAVAILABLE' }`.

## 10. Маршрутизация и доступность (#763)

Маршрутизация моделей и исполнителей реализована в `server/ocw-server/lib/availability.mjs`,
`server/ocw-server/lib/gates.mjs`, `server/ocw-server/lib/assessment.mjs`,
`server/ocw-server/lib/profiles.mjs`, `server/ocw-server/lib/executor-select.mjs`,
`server/ocw-server/lib/cooldown.mjs`, `server/ocw-server/lib/shadow.mjs` и
`server/ocw-server/lib/router.mjs` (функция `routeTask`).

Последовательность допуска (doc:118 / #763):
**hard eligibility → качественный профиль роли → оценка utility → резервирование квоты → выполнение → outcome telemetry**.
Статический tier — bootstrap/fallback, не единственный сигнал.

### 10.1 Матрица доступности

Матрица `model × gateway × executor × taskProfile` с состояниями:
`available`, `degraded`, `cooldown`, `quota_exhausted`, `unsupported`, `unverified`, `disabled`,
каждая с `ttl` и `reason`. **Capability** (может ли модель технически выполнить задачу: visión,
инструменты, harness, контекст) и **availability** (доступна ли сейчас: квота, cooldown, сеть,
креды, конкуренция) разделены. Эндпоинт: `GET /route/availability`.

### 10.2 Hard gates

Проверяются перед маршрутизацией: creds, network, context, tools, vision, harness, provider,
freshness, общая квотная база, concurrency. Неизвестная квота/качество ≠ бесконечности/100 —
без данных модель не допускается (`unverified`/`fail`). Эндпоинт: `GET /eligibility/:model?role=`.

### 10.3 Оценка задачи

Читает полную карточку (checklist, ревизия, проект, критерии). Кэш-ключ оценки:
`project + taskId + revision + criteriaHash + policyVersion`. Пустой ключ невозможен — отсутствующие
поля получают явные маркеры, исключая коллизии. Текст-ссылка (только URL в карточке) помечается
`link-only` и не заменяется на фиктивную оценку. Эндпоинт: `GET /route/assess`.

### 10.4 Профили角色 и utility

Профили `interactive / code / review / research / lead` с quality floor (QlocalLower) и reliability
floor (Rlower), затем utility U по doc:118. `explain` включает отклонённых кандидатов,
evidence/coverage и fallback reason.

### 10.5 Выбор исполнителя

Учитывает профиль задачи, версию harness/конфига, ресурсы исполнителя (maxConcurrentTasks,
загрузка) и измеренное время принятого результата — отдельно по сложности simple/medium/complex
(разные сложности не сравниваются одним средним).

### 10.6 Cooldown / circuit-breaker

Цепи `closed / open / half_open` для пары model×executor, backoff+jitter, Retry-After.
Резерв общей квоты атомарный (`quotaPoolReserve`). Fallback не зацикливается (maxDepth).
Неизвестные модели — только ограниченное exploration на безопасных задачах.

### 10.7 Внедрение: shadow / canary / rollback

До включения — shadow mode (маршрут вычисляется, не применяется), затем replay сценариев
(slow-fast-but-wrong, 429, shared quota, stale, no data), canary и rollback. Рейтинговый gate
не обходится в любом режиме — main и приёмку рейтинги не обходят.
