-- OCW аналитика: снимки рейтингов Q/R/S (#675 подзадача 2, контракт #761).
-- Применяется одной транзакцией (psql --single-transaction --set ON_ERROR_STOP=1 --file ...).
-- Идемпотентно: CREATE TABLE IF NOT EXISTS, CREATE OR REPLACE VIEW,
-- ALTER TABLE ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS.
-- ts_* таблицы TaskService и схема public не затрагиваются. Ключи API и полные промпты не хранятся.
-- service_role — полный доступ (сервер), клиент — только свои строки своего project через RLS.

-- ---------- an_rating_snapshots — versioned снимки рейтингов Q/R/S ----------

create table if not exists analytics.an_rating_snapshots (
  id bigserial primary key,
  snapshot_id text not null unique,
  project text not null,
  model text,
  endpoint text,
  profile text,
  policy_version text,
  q jsonb,
  r jsonb,
  s jsonb,
  volume jsonb,
  confidence text,
  coverage double precision,
  status text,
  measured_at timestamptz,
  valid_until timestamptz,
  created_at timestamptz not null default now()
);

comment on table analytics.an_rating_snapshots is 'Versioned снимки рейтингов Q/R/S по модели, эндпоинту и профилю (задача #675).';
comment on column analytics.an_rating_snapshots.snapshot_id is 'Внешний идентификатор снимка (идемпотентный ключ upsert).';
comment on column analytics.an_rating_snapshots.project is 'Проект для изоляции RLS.';
comment on column analytics.an_rating_snapshots.model is 'Идентификатор модели.';
comment on column analytics.an_rating_snapshots.endpoint is 'Идентификатор эндпоинта.';
comment on column analytics.an_rating_snapshots.profile is 'Профиль.';
comment on column analytics.an_rating_snapshots.policy_version is 'Версия policy расчёта (ocw-rating/v1 и др.).';
comment on column analytics.an_rating_snapshots.q is 'Компонент качества Q (jsonb).';
comment on column analytics.an_rating_snapshots.r is 'Компонент надёжности R (jsonb).';
comment on column analytics.an_rating_snapshots.s is 'Компонент скорости S (jsonb).';
comment on column analytics.an_rating_snapshots.volume is 'Компонент объёма (jsonb).';
comment on column analytics.an_rating_snapshots.confidence is 'Уровень доверия: high|medium|low.';
comment on column analytics.an_rating_snapshots.coverage is 'Доля наличия компонентов данных (0..1).';
comment on column analytics.an_rating_snapshots.status is 'Статус снимка: measured|provisional|insufficient|stale.';
comment on column analytics.an_rating_snapshots.measured_at is 'Время измерения.';
comment on column analytics.an_rating_snapshots.valid_until is 'Время до которого снимок считается актуальным.';
comment on column analytics.an_rating_snapshots.created_at is 'Время создания записи.';

alter table analytics.an_rating_snapshots enable row level security;

-- ---------- service_role — полный доступ (серверный quality-store) ----------

do $$
declare t text;
begin
  for t in
    select 'analytics.' || tablename
    from pg_tables
    where schemaname = 'analytics' and tablename = 'an_rating_snapshots'
  loop
    execute format('alter table %s enable row level security', t);
    execute format('create policy if not exists %s_service_role_full on %s for all to service_role using (true) with check (true)',
                   t, t);
    execute format('grant all on table %s to service_role', t);
  end loop;
end $$;

-- ---------- Клиентская политика read — только свои строки своего project, только SELECT ----------

do $$
declare t text;
begin
  for t in
    select 'analytics.' || tablename
    from pg_tables
    where schemaname = 'analytics' and tablename = 'an_rating_snapshots'
  loop
    execute format('create policy if not exists %s_client_read on %s for select to anon, authenticated'
                   ' using (coalesce(request.jwt.claims->>'',project'', '''') = project)', t, t);
    execute format('grant select on table %s to anon, authenticated', t);
  end loop;
end $$;

-- ---------- Безопасное клиентское представление ----------

create or replace view analytics.v_rating_snapshots_by_project as
select
  id,
  snapshot_id,
  project,
  model,
  endpoint,
  profile,
  policy_version,
  q,
  r,
  s,
  volume,
  confidence,
  coverage,
  status,
  measured_at,
  valid_until,
  created_at
from analytics.an_rating_snapshots
where project = coalesce(current_setting('request.jwt.claims', true)::json->>'project', '');

grant select on analytics.v_rating_snapshots_by_project to anon, authenticated;

comment on view analytics.v_rating_snapshots_by_project is 'Безопасное клиентское представление: снимки рейтингов Q/R/S только своего project, без сырых событий других проектов.';

-- ---------- Индексы для фильтров и cursor-пагинации ----------

create index if not exists an_rating_snapshots_project
  on analytics.an_rating_snapshots (project, measured_at desc, id desc);
create index if not exists an_rating_snapshots_model
  on analytics.an_rating_snapshots (model, measured_at desc, id desc);
create index if not exists an_rating_snapshots_endpoint
  on analytics.an_rating_snapshots (endpoint, measured_at desc, id desc);
create index if not exists an_rating_snapshots_profile
  on analytics.an_rating_snapshots (profile, measured_at desc, id desc);
create index if not exists an_rating_snapshots_policy
  on analytics.an_rating_snapshots (policy_version, measured_at desc, id desc);
create index if not exists an_rating_snapshots_snapshot_id
  on analytics.an_rating_snapshots (snapshot_id);
create index if not exists an_rating_snapshots_cursor
  on analytics.an_rating_snapshots (measured_at desc, id desc);
