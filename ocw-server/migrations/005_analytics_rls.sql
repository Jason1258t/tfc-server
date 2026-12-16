-- OCW аналитика: политики доступа (RLS) на таблицы analytics.an_* и безопасные клиентские представления.
-- Применяется одной транзакцией (psql --single-transaction --set ON_ERROR_STOP=1 --file ...).
-- Идемпотентно: ALTER TABLE ... ENABLE ROW LEVEL SECURITY (повторный вызов безопасен),
-- CREATE POLICY IF NOT EXISTS, CREATE OR REPLACE VIEW.
-- ts_* таблицы TaskService и схема public не затрагиваются.
-- service-role ключ — только на сервере (OCW analysis repo adapter), обходит RLS, никогда не попадает в браузер/раннер/логи.
-- Клиент (браузер/сайт) читает через analysis client adapter с ограниченным ключом (anon/registered):
-- только SELECT своих строк своего project через RLS (request.jwt.claims.project).
-- Аналитика не хранит ключи API и полные промпты — см. схему 003/004, колонка config — несекретный конфиг исполнителя.

-- ---------- 1. RLS включён на всех таблицах аналитики (идемпотентно) ----------

alter table analytics.an_raw_events enable row level security;
alter table analytics.an_requests enable row level security;
alter table analytics.an_attempts enable row level security;
alter table analytics.an_sessions enable row level security;
alter table analytics.an_benchmark_runs enable row level security;
alter table analytics.an_benchmark_results enable row level security;
alter table analytics.an_external_evidence enable row level security;
alter table analytics.an_aggregates enable row level security;
alter table analytics.an_policy_versions enable row level security;

-- ---------- 2. service_role — полный доступ (серверный repo adapter) ----------

-- service_role в Supabase обходит RLS; политика фиксирует намерение и не ограничивает сервер.
-- Права на таблицы выдаются явно, чтобы серверный адаптер мог читать и писать аналитику.
do $$
declare t text;
begin
  for t in
    select 'analytics.' || tablename
    from pg_tables
    where schemaname = 'analytics' and tablename like 'an\_%' escape '\'
  loop
    execute format('alter table %s enable row level security', t);
    execute format('create policy if not exists %s_service_role_full on %s for all to service_role using (true) with check (true)',
                   t, t);
    execute format('grant all on table %s to service_role', t);
  end loop;
end $$;

-- ---------- 3. Клиентская политика read — только свои строки своего project, только SELECT ----------

-- Фильтр по project через claim JWT: coalesce(request.jwt.claims->>'project','') = project.
-- Ключ без project claim или с чужым project получает пустой результат ('' не совпадает с NOT NULL project).
do $$
declare t text;
begin
  for t in
    select 'analytics.' || tablename
    from pg_tables
    where schemaname = 'analytics' and tablename like 'an\_%' escape '\'
  loop
    execute format('create policy if not exists %s_client_read on %s for select to anon, authenticated'
                   ' using (coalesce(request.jwt.claims->>'',project'', '''') = project)', t, t);
    execute format('grant select on table %s to anon, authenticated', t);
  end loop;
end $$;

-- Примечание: политик INSERT/UPDATE/DELETE для anon/authenticated НЕ создаётся.
-- Браузерный/сайтовый клиент не может писать analytics напрямую — запись только через
-- серверный repo adapter с service-role. Если нужна вставка клиентом — только через строго
-- ограниченную RPC с валидацией (не входит в эту миграцию).

-- ---------- 4. Безопасные клиентские представления (read-only, без сырых событий других проектов) ----------

-- analytics.v_aggregates_by_project — предвычисленные агрегаты (7д/30д) только своего project.
-- request.jwt.claims доступен только в политиках RLS; в представлениях используется current_setting(...).
create or replace view analytics.v_aggregates_by_project as
select
  project,
  period,
  period_start,
  period_end,
  model,
  endpoint,
  executor,
  profile,
  event_count,
  success_count,
  error_count,
  avg_duration_ms,
  tokens_in_total,
  tokens_out_total,
  updated_at
from analytics.an_aggregates
where project = coalesce(current_setting('request.jwt.claims', true)::json->>'project', '');

-- analytics.v_client_metrics — сводные метрики по собственному project (без раскрытия сырых событий).
create or replace view analytics.v_client_metrics as
select
  project,
  count(*) filter (where event_type = 'start') as starts,
  count(*) filter (where event_type = 'end') as ends,
  count(*) filter (where outcome = 'error') as errors,
  count(*) filter (where origin = 'live') as live_events,
  count(distinct session_id) as sessions,
  count(distinct attempt_id) as attempts,
  min(occurred_at) as first_event,
  max(occurred_at) as last_event
from analytics.an_raw_events
where project = coalesce(current_setting('request.jwt.claims', true)::json->>'project', '')
group by project;

-- analytics.v_client_attempts — попытки исполнения только своего project.
create or replace view analytics.v_client_attempts as
select
  attempt_id,
  project,
  task_id,
  task_revision,
  executor,
  status,
  attempt_no,
  retry_index,
  origin,
  started_at,
  ended_at,
  duration_ms,
  tokens_in,
  tokens_out,
  model,
  endpoint,
  session_id,
  outcome,
  error_class,
  created_at
from analytics.an_attempts
where project = coalesce(current_setting('request.jwt.claims', true)::json->>'project', '');

-- analytics.v_client_sessions — сессии только своего project.
create or replace view analytics.v_client_sessions as
select
  session_id,
  project,
  role,
  task_id,
  attempt_id,
  parent_session_id,
  started_at,
  ended_at,
  status,
  created_at
from analytics.an_sessions
where project = coalesce(current_setting('request.jwt.claims', true)::json->>'project', '');

grant select on analytics.v_aggregates_by_project to anon, authenticated;
grant select on analytics.v_client_metrics to anon, authenticated;
grant select on analytics.v_client_attempts to anon, authenticated;
grant select on analytics.v_client_sessions to anon, authenticated;

-- ---------- 5. Негативные сценарии (документация политик, проверяются SQL) ----------

-- Сценарий N1: клиент с project=A не видит строки project=B.
--   set role anon; set request.jwt.claims to '{"project":"A"}';
--   select count(*) from analytics.an_raw_events where project='B';   -- 0 (политика client_read отфильтровала)
--   select * from analytics.v_aggregates_by_project where project='B'; -- 0 (фильтр внутри представления)
--   Сырые события, попытки, сессии, бенчмарки, свидетельства, агрегаты — изоляция по project.

-- Сценарий N2: клиент не может вставить/обновить/удалить через клиентский ключ.
--   set role anon; insert into analytics.an_raw_events (...) values (...);   -- ошибка: нет политики INSERT
--   update / delete аналогично — нет политик для anon/authenticated.

-- Сценарий N3: service_role обходит RLS — только сервер.
--   service_role ключ (серверный repo adapter) читает/пишет все строки всех проектов;
--   ключ не попадает в браузер/раннер/логи.

-- Сценарий N4: ключ без project claim или с чужым project — отказ/пусто.
--   set role anon; set request.jwt.claims to '{}';  -- нет project
--   select * from analytics.an_raw_events;           -- пусто (coalesce -> '' <> project)
--   set request.jwt.claims to '{"project":"B"}';     -- чужой project
--   select * from analytics.an_raw_events where project='A'; -- пусто

-- Примечание: в Supabase `request.jwt.claims` — jsonb переменная сессии, заполняется из JWT клиента.
-- service_role не имеет claim project, но обходит RLS и не фильтируется этим выражением.

comment on view analytics.v_aggregates_by_project is 'Безопасное клиентское представление: агрегаты (7д/30д) только своего project, без сырых событий других проектов.';
comment on view analytics.v_client_metrics is 'Безопасное клиентское представление: сводные метрики генерации только своего project.';
comment on view analytics.v_client_attempts is 'Безопасное клиентское представление: попытки исполнения только своего project.';
comment on view analytics.v_client_sessions is 'Безопасное клиентское представление: сессии только своего project.';
