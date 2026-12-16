-- OCW аналитика: таблицы бенчмарков, внешних свидетельств, агрегатов и версий policy.
-- Применяется одной транзакцией (psql --single-transaction --set ON_ERROR_STOP=1 --file ...).
-- Идемпотентно: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS.
-- ts_* таблицы TaskService и схема public не затрагиваются. Ключи API и полные промпты не хранятся.
-- RLS: таблицы включают row level security, политики добавляются отдельным исполнителем в п.4;
-- изоляция по проекту — колонка project в каждой таблице.

-- ---------- an_benchmark_runs — прогоны бенчмарков (manifest, конфиг, бюджет) ----------

create table if not exists analytics.an_benchmark_runs (
  id bigserial primary key,
  run_id text not null,
  project text not null,
  model text,
  manifest jsonb,
  config jsonb,
  budget jsonb,
  started_at timestamptz,
  ended_at timestamptz,
  duration_ms bigint,
  status text,
  created_at timestamptz not null default now(),
  constraint an_benchmark_runs_uk unique (run_id)
);

comment on table analytics.an_benchmark_runs is 'Прогоны бенчмарков: manifest, конфиг и бюджет прогона.';
comment on column analytics.an_benchmark_runs.run_id is 'Идентификатор прогона бенчмарка.';
comment on column analytics.an_benchmark_runs.project is 'Проект для изоляции RLS.';
comment on column analytics.an_benchmark_runs.model is 'Идентификатор модели.';
comment on column analytics.an_benchmark_runs.manifest is 'Манифест прогона (кейсы, настройки, окружение).';
comment on column analytics.an_benchmark_runs.config is 'Конфиг прогона (не содержит ключей API и полных промптов).';
comment on column analytics.an_benchmark_runs.budget is 'Бюджет прогона (токены, время, стоимость).';
comment on column analytics.an_benchmark_runs.started_at is 'Время начала прогона.';
comment on column analytics.an_benchmark_runs.ended_at is 'Время окончания прогона.';
comment on column analytics.an_benchmark_runs.duration_ms is 'Длительность прогона (мс).';
comment on column analytics.an_benchmark_runs.status is 'Статус прогона.';

alter table analytics.an_benchmark_runs enable row level security;

-- ---------- an_benchmark_results — результаты бенчмарков (кейс, скор, верикт, evidence) ----------

create table if not exists analytics.an_benchmark_results (
  id bigserial primary key,
  run_id text not null,
  project text not null,
  case_id text not null,
  case_name text,
  score double precision,
  verdict text,
  evidence jsonb,
  model text,
  created_at timestamptz not null default now()
);

comment on table analytics.an_benchmark_results is 'Результаты бенчмарков: кейс, скор, верикт, доказательства.';
comment on column analytics.an_benchmark_results.run_id is 'Ссылка на прогона бенчмарка (an_benchmark_runs.run_id).';
comment on column analytics.an_benchmark_results.project is 'Проект для изоляции RLS.';
comment on column analytics.an_benchmark_results.case_id is 'Идентификатор кейса.';
comment on column analytics.an_benchmark_results.case_name is 'Название кейса.';
comment on column analytics.an_benchmark_results.score is 'Скор кейса.';
comment on column analytics.an_benchmark_results.verdict is 'Вердикт по кейсу.';
comment on column analytics.an_benchmark_results.evidence is 'Доказательства (ссылки, логи, хеши).';
comment on column analytics.an_benchmark_results.model is 'Идентификатор модели.';

alter table analytics.an_benchmark_results enable row level security;

-- ---------- an_external_evidence — внешние свидетельства (URL, издатель, дата, версия, модель, скор, выборка/CI) ----------

create table if not exists analytics.an_external_evidence (
  id bigserial primary key,
  evidence_id text not null,
  project text not null,
  url text not null,
  publisher text,
  published_at timestamptz,
  retrieved_at timestamptz not null default now(),
  benchmark text,
  version text,
  model text,
  score double precision,
  sample_size integer,
  confidence_interval text,
  created_at timestamptz not null default now(),
  constraint an_external_evidence_uk unique (evidence_id)
);

comment on table analytics.an_external_evidence is 'Внешние свидетельства: URL, издатель, дата, версия бенчмарка/модели, скор, выборка/CI.';
comment on column analytics.an_external_evidence.evidence_id is 'Идентификатор свидетельства.';
comment on column analytics.an_external_evidence.project is 'Проект для изоляции RLS.';
comment on column analytics.an_external_evidence.url is 'URL источника.';
comment on column analytics.an_external_evidence.publisher is 'Издатель/автор источника.';
comment on column analytics.an_external_evidence.published_at is 'Дата публикации источника.';
comment on column analytics.an_external_evidence.retrieved_at is 'Время извлечения свидетельства.';
comment on column analytics.an_external_evidence.benchmark is 'Версия/имя бенчмарка.';
comment on column analytics.an_external_evidence.version is 'Версия (бенчмарка или модели).';
comment on column analytics.an_external_evidence.model is 'Идентификатор модели.';
comment on column analytics.an_external_evidence.score is 'Скор из источника.';
comment on column analytics.an_external_evidence.sample_size is 'Размер выборки.';
comment on column analytics.an_external_evidence.confidence_interval is 'Доверительный интервал.';

alter table analytics.an_external_evidence enable row level security;

-- ---------- an_aggregates — предвычисленные агрегаты (7д/30д, по модель/эндпоинт/исполнитель/профиль) ----------

create table if not exists analytics.an_aggregates (
  id bigserial primary key,
  project text not null,
  period text not null check (period in ('7d', '30d')),
  period_start timestamptz not null,
  period_end timestamptz not null,
  model text,
  endpoint text,
  executor text,
  profile text,
  event_count bigint not null default 0,
  success_count bigint not null default 0,
  error_count bigint not null default 0,
  avg_duration_ms double precision,
  tokens_in_total bigint not null default 0,
  tokens_out_total bigint not null default 0,
  updated_at timestamptz not null default now(),
  constraint an_aggregates_uk unique (project, period, period_start, model, endpoint, executor, profile)
);

comment on table analytics.an_aggregates is 'Предвычисленные агрегаты за 7д/30д по модели, эндпоинту, исполнителю и профилю.';
comment on column analytics.an_aggregates.project is 'Проект для изоляции RLS.';
comment on column analytics.an_aggregates.period is 'Период агрегации (7d | 30d).';
comment on column analytics.an_aggregates.period_start is 'Начало периода.';
comment on column analytics.an_aggregates.period_end is 'Конец периода.';
comment on column analytics.an_aggregates.model is 'Идентификатор модели.';
comment on column analytics.an_aggregates.endpoint is 'Идентификатор эндпоинта.';
comment on column analytics.an_aggregates.executor is 'Исполнитель.';
comment on column analytics.an_aggregates.profile is 'Профиль.';
comment on column analytics.an_aggregates.event_count is 'Количество событий.';
comment on column analytics.an_aggregates.success_count is 'Количество успешных.';
comment on column analytics.an_aggregates.error_count is 'Количество ошибочных.';
comment on column analytics.an_aggregates.avg_duration_ms is 'Средняя длительность (мс).';
comment on column analytics.an_aggregates.tokens_in_total is 'Сумма входящих токенов.';
comment on column analytics.an_aggregates.tokens_out_total is 'Сумма исходящих токенов.';
comment on column analytics.an_aggregates.updated_at is 'Время последнего пересчёта.';

alter table analytics.an_aggregates enable row level security;

-- ---------- an_policy_versions — версии policy (дата вступления, пороги, формулы) ----------

create table if not exists analytics.an_policy_versions (
  id bigserial primary key,
  policy_version text not null,
  effective_at timestamptz not null,
  thresholds jsonb,
  formulas jsonb,
  project text,
  created_at timestamptz not null default now(),
  constraint an_policy_versions_uk unique (policy_version)
);

comment on table analytics.an_policy_versions is 'Версии policy: дата вступления, пороги, formule.';
comment on column analytics.an_policy_versions.policy_version is 'Версия policy.';
comment on column analytics.an_policy_versions.effective_at is 'Дата вступления в силу.';
comment on column analytics.an_policy_versions.thresholds is 'Пороги (jsonb).';
comment on column analytics.an_policy_versions.formulas is 'Формулы расчёта (jsonb).';
comment on column analytics.an_policy_versions.project is 'Проект для изоляции RLS.';

alter table analytics.an_policy_versions enable row level security;

-- ---------- индексы (фильтры + cursor-пагинация) ----------

-- an_benchmark_runs
create index if not exists an_benchmark_runs_project on analytics.an_benchmark_runs (project, started_at desc, id desc);
create index if not exists an_benchmark_runs_run on analytics.an_benchmark_runs (run_id);
create index if not exists an_benchmark_runs_model on analytics.an_benchmark_runs (model, started_at desc, id desc);
create index if not exists an_benchmark_runs_status on analytics.an_benchmark_runs (status, started_at desc, id desc);
create index if not exists an_benchmark_runs_cursor on analytics.an_benchmark_runs (started_at desc, id desc);

-- an_benchmark_results
create index if not exists an_benchmark_results_project on analytics.an_benchmark_results (project, created_at desc, id desc);
create index if not exists an_benchmark_results_run on analytics.an_benchmark_results (run_id, created_at desc, id desc);
create index if not exists an_benchmark_results_case on analytics.an_benchmark_results (case_id, created_at desc, id desc);
create index if not exists an_benchmark_results_model on analytics.an_benchmark_results (model, created_at desc, id desc);
create index if not exists an_benchmark_results_cursor on analytics.an_benchmark_results (created_at desc, id desc);

-- an_external_evidence
create index if not exists an_external_evidence_project on analytics.an_external_evidence (project, retrieved_at desc, id desc);
create index if not exists an_external_evidence_evidence on analytics.an_external_evidence (evidence_id);
create index if not exists an_external_evidence_url on analytics.an_external_evidence (url);
create index if not exists an_external_evidence_model on analytics.an_external_evidence (model, retrieved_at desc, id desc);
create index if not exists an_external_evidence_benchmark on analytics.an_external_evidence (benchmark, retrieved_at desc, id desc);
create index if not exists an_external_evidence_cursor on analytics.an_external_evidence (retrieved_at desc, id desc);

-- an_aggregates
create index if not exists an_aggregates_project on analytics.an_aggregates (project, period, period_start desc);
create index if not exists an_aggregates_model on analytics.an_aggregates (model, period, period_start desc);
create index if not exists an_aggregates_endpoint on analytics.an_aggregates (endpoint, period, period_start desc);
create index if not exists an_aggregates_executor on analytics.an_aggregates (executor, period, period_start desc);
create index if not exists an_aggregates_profile on analytics.an_aggregates (profile, period, period_start desc);

-- an_policy_versions
create index if not exists an_policy_versions_project on analytics.an_policy_versions (project, effective_at desc);
create index if not exists an_policy_versions_version on analytics.an_policy_versions (policy_version);
create index if not exists an_policy_versions_effective on analytics.an_policy_versions (effective_at desc);
