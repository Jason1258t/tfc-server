-- OCW аналитика: обслуживание агрегатов и retention (п.5 чек-листа #761).
-- Применяется одной транзакцией (psql --single-transaction --set ON_ERROR_STOP=1 --file ...).
-- Идемпотентно: ALTER TABLE ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION,
-- CREATE OR REPLACE VIEW, DELETE ... WHERE.
-- ts_* таблицы TaskService и схема public не затрагиваются.
-- service_role — полный доступ к функции; клиент — только через view.

-- ---------- 0. Предусловие: таблица агрегатов существует (создана миграцией 004) ----------
do $$
begin
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'analytics' and table_name = 'an_aggregates'
  ) then
    raise sqlstate '42P01' using message = 'analytics.an_aggregates не найден (нужна миграция 004)';
  end if;
end $$;

-- ---------- 1. Новые колонки атрибутивности в an_aggregates (видимы потребителю) ----------
-- stale — признак устаревания агрегата (boolean).
-- asOf — время последнего события в периоде (timestamptz).
-- sourceCount — число уникальных производителей/источников событий в периоде (bigint).
-- coverage — доля периода, покрытого событиями (0..1, double precision).
alter table analytics.an_aggregates
  add column if not exists stale boolean not null default false;
alter table analytics.an_aggregates
  add column if not exists asOf timestamptz;
alter table analytics.an_aggregates
  add column if not exists sourceCount bigint not null default 0;
alter table analytics.an_aggregates
  add column if not exists coverage double precision not null default 0
    check (coverage >= 0 and coverage <= 1);

comment on column analytics.an_aggregates.stale is 'Признак устаревания агрегата: true если в окне нет событий или период не покрыт событиями.';
comment on column analytics.an_aggregates.asOf is 'Время последнего события в периоде (источник правды для "актуальности").';
comment on column analytics.an_aggregates.sourceCount is 'Число уникальных producer_id (источников событий) в периоде.';
comment on column analytics.an_aggregates.coverage is 'Доля периода [period_start, period_end), покрытого событиями: (max(occurred_at) - period_start) / period_length, обрезанная до [0,1].';
comment on table analytics.an_aggregates is
'Предвычисленные агрегаты за 7д/30д по модели, эндпоинту, исполнителю и профилю. Дополнено атрибутивностью: stale, asOf, sourceCount, coverage (п.5 #761).';

-- ---------- 2. Функция refresh_aggregates (SQL) ----------
-- Вычисляет агрегат за период из an_raw_events, группирует по
-- (model, endpoint, executor, profile), считает:
--   event_count, success_count (outcome='success'), error_count (outcome='error'),
--   avg_duration_ms (duration_ms), tokens_in_total, tokens_out_total,
--   asOf (max occurred_at), sourceCount (count distinct producer_id),
--   coverage (доля покрытия периода событиями, 0..1), stale (признак устаревания).
-- Upsert по уникальности (project, period, period_start, model, endpoint, executor, profile).
-- Идемпотентно: повторный вызов для того же периода перезаписывает строку.
create or replace function analytics.refresh_aggregates(
  p_project text,
  p_period text,
  p_period_start timestamptz
) returns void language sql as $$
  with params as (
    select
      p_project as project,
      p_period as period,
      p_period_start as period_start,
      case p_period
        when '7d'  then p_period_start + interval '7 days'
        when '30d' then p_period_start + interval '30 days'
        else p_period_start + interval '30 days'
      end as period_end
  ),
  src as (
    select
      r.model,
      r.endpoint,
      r.executor,
      r.profile,
      count(*) as event_count,
      count(*) filter (where r.outcome = 'success') as success_count,
      count(*) filter (where r.outcome = 'error') as error_count,
      avg(r.duration_ms::double precision) as avg_duration_ms,
      coalesce(sum(coalesce(r.tokens_in, 0)), 0) as tokens_in_total,
      coalesce(sum(coalesce(r.tokens_out, 0)), 0) as tokens_out_total,
      max(r.occurred_at) as asOf,
      count(distinct r.producer_id) as sourceCount,
      -- coverage: доля периода от начала до последнего события, обрезанная до [0,1]
      least(1, greatest(0,
        extract(epoch from (max(r.occurred_at) - p.period_start)) /
        nullif(extract(epoch from (p.period_end - p.period_start)), 0)
      )) as coverage
    from analytics.an_raw_events r
    cross join params p
    where r.project = p.project
      and r.occurred_at >= p.period_start
      and r.occurred_at < p.period_end
    group by r.model, r.endpoint, r.executor, r.profile
  ),
  upserted as (
    insert into analytics.an_aggregates (
      project, period, period_start, period_end,
      model, endpoint, executor, profile,
      event_count, success_count, error_count,
      avg_duration_ms, tokens_in_total, tokens_out_total,
      asOf, sourceCount, coverage, stale, updated_at
    )
    select
      p.project, p.period, p.period_start, p.period_end,
      s.model, s.endpoint, s.executor, s.profile,
      s.event_count, s.success_count, s.error_count,
      s.avg_duration_ms, s.tokens_in_total, s.tokens_out_total,
      s.asOf, s.sourceCount, s.coverage,
      -- stale: нет событий в окне (event_count = 0) или окно не покрыто событиями
      (s.event_count = 0 or s.coverage < 1) as stale,
      now()
    from params p
    cross join lateral (
      select * from src
    ) s
    on conflict (project, period, period_start, model, endpoint, executor, profile) do update set
      period_end = excluded.period_end,
      event_count = excluded.event_count,
      success_count = excluded.success_count,
      error_count = excluded.error_count,
      avg_duration_ms = excluded.avg_duration_ms,
      tokens_in_total = excluded.tokens_in_total,
      tokens_out_total = excluded.tokens_out_total,
      asOf = excluded.asOf,
      sourceCount = excluded.sourceCount,
      coverage = excluded.coverage,
      stale = excluded.stale,
      updated_at = excluded.updated_at;
  )
  select 1;
$$;

comment on function analytics.refresh_aggregates(text, text, timestamptz) is
'Пересчитывает агрегат за период из an_raw_events (п.5 #761). Считает event_count/success_count/error_count/avg_duration_ms/токены, asOf/sourceCount/coverage/stale. Upsert по уникальности (project,period,period_start,model,endpoint,executor,profile). service_role — полный доступ; клиент читает через view.';

-- ---------- 3. Помощник: текст интервала периода ----------
create or replace function analytics.period_interval(p_period text) returns interval language sql immutable as $$
  select case p_period
    when '7d'  then interval '7 days'
    when '30d' then interval '30 days'
    else interval '30 days'
  end;
$$;

-- ---------- 4. Процедура retention: удаление старых raw событий и агрегатов ----------
-- Удаляет raw события старше OCW_ANALYTICS_RAW_RETENTION_DAYS (по occurred_at).
-- Удаляет агрегаты старше OCW_ANALYTICS_AGGREGATE_RETENTION_DAYS (по period_start).
-- Идемпотентно, безопасно: удаление только по occurred_at / period_start,
-- без семантики сессий (см. документацию). Параметры — для явного управления;
-- по умолчанию читаются из переменных окружения сервера (не из БД — БД не имеет доступа к env),
-- поэтому пороги передаются явно вызывающим кодом.
create or replace procedure analytics.retention_cleanup(
  p_raw_retention_days integer default 30,
  p_aggregate_retention_days integer default 365
) language plpgsql as $$
declare
  v_raw_deleted bigint;
  v_agg_deleted bigint;
begin
  -- Удаление старых сырых событий по occurred_at.
  delete from analytics.an_raw_events
  where occurred_at < now() - (p_raw_retention_days || ' days')::interval;
  get diagnostics v_raw_deleted = row_count;

  -- Удаление старых агрегатов по периоду (period_start).
  delete from analytics.an_aggregates
  where period_start < now() - (p_aggregate_retention_days || ' days')::interval;
  get diagnostics v_agg_deleted = row_count;

  raise notice 'retention_cleanup: raw_deleted=%, aggregate_deleted=%', v_raw_deleted, v_agg_deleted;
end;
$$;

comment on procedure analytics.retention_cleanup(integer, integer) is
'Удаляет raw события старше raw_retention_days (по occurred_at) и агрегаты старше aggregate_retention_days (по period_start). Идемпотентно, по occurred_at/period_start. service_role — только сервер.';

-- ---------- 5. Права: service_role — полный доступ к функции/процедуре ----------
grant execute on function analytics.refresh_aggregates(text, text, timestamptz) to service_role;
grant execute on procedure analytics.retention_cleanup(integer, integer) to service_role;
grant execute on function analytics.period_interval(text) to service_role;

-- ---------- 6. Обновлённое безопасное клиентское представление ----------
-- Возвращает агрегаты вместе со stale/asOf/sourceCount/coverage, только своего project.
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
  updated_at,
  stale,
  asOf,
  sourceCount,
  coverage
from analytics.an_aggregates
where project = coalesce(current_setting('request.jwt.claims', true)::json->>'project', '');

grant select on analytics.v_aggregates_by_project to anon, authenticated;

comment on view analytics.v_aggregates_by_project is
'Безопасное клиентское представление: агрегаты (7д/30д) только своего project с атрибутивностью stale/asOf/sourceCount/coverage, без сырых событий других проектов.';

-- ---------- 7. Индекс на occurred_at для retention (идемпотентно, дублирует п.1 при необходимости) ----------
create index if not exists an_raw_events_occurred_at_retention
  on analytics.an_raw_events (occurred_at);
