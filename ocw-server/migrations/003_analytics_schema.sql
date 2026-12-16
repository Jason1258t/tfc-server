-- OCW аналитика (worker analytics/telemetry/derived metrics): схема и базовые таблицы.
-- Применяется одной транзакцией (psql --single-transaction --set ON_ERROR_STOP=1 --file ...).
-- Идемпотентно: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS.
-- ts_* таблицы TaskService и схема public не затрагиваются. Аналитика не хранит ключи API
-- и полные промпты (см. колонку config — только несекретный конфиг исполнителя).
-- RLS: таблицы включают row level security, политики добавляются отдельным исполнителем в п.4;
-- изоляция по проекту — колонка project в каждой таблице.

-- ---------- схема аналитики ----------

create schema if not exists analytics;

-- ---------- an_raw_events — обязательная запись события генерации ----------
-- start/update/end различаются по event_type; финал не теряется при раннем start
-- thanks to идемпотентной вставке по UNIQUE(producer_id, event_id) (ON CONFLICT DO NOTHING на уровне клиента).

create table if not exists analytics.an_raw_events (
  id bigserial primary key,
  event_id text not null,
  producer_id text not null,
  schema_version text not null default '1',
  event_type text not null,
  occurred_at timestamptz not null,
  received_at timestamptz not null default now(),
  project text not null,
  task_id text,
  task_revision text,
  attempt_id text,
  executor text,
  config jsonb,
  session_id text,
  parent_session_id text,
  role text,
  logical_request_id text,
  physical_call_id text,
  retry_index integer not null default 0,
  model text,
  endpoint text,
  origin text not null default 'live' check (origin in ('live', 'probe', 'benchmark')),
  outcome text,
  error_class text,
  created_at timestamptz not null default now(),
  constraint an_raw_events_uk unique (producer_id, event_id)
);

comment on table analytics.an_raw_events is 'Сырые события генерации OpenCode Worker: старт/обновление/завершение вызова. Идемпотентны по (producer_id, event_id). Не содержат ключей API и полных промптов.';
comment on column analytics.an_raw_events.id is 'Внутренний surrogate key (для cursor-пагинации по occurred_at, id).';
comment on column analytics.an_raw_events.event_id is 'Идентификатор события у производителя.';
comment on column analytics.an_raw_events.producer_id is 'Идентификатор производителя события (воркер/инстанс).';
comment on column analytics.an_raw_events.schema_version is 'Версия схемы события.';
comment on column analytics.an_raw_events.event_type is 'Тип события (start/update/end и прочие различимые типы).';
comment on column analytics.an_raw_events.occurred_at is 'Время события (источник правды для сортировки и курсора).';
comment on column analytics.an_raw_events.received_at is 'Время приёма события в аналитику.';
comment on column analytics.an_raw_events.project is 'Проект для изоляции RLS.';
comment on column analytics.an_raw_events.task_id is 'Связанная задача (аналитика не владеет задачами — ссылка только).';
comment on column analytics.an_raw_events.task_revision is 'Ревизия задачи на момент события.';
comment on column analytics.an_raw_events.attempt_id is 'Связанная попытка.';
comment on column analytics.an_raw_events.executor is 'Исполнитель события.';
comment on column analytics.an_raw_events.config is 'Конфиг исполнителя — без секретных ключей и полных промптов.';
comment on column analytics.an_raw_events.session_id is 'Сессия события.';
comment on column analytics.an_raw_events.parent_session_id is 'Родительская сессия.';
comment on column analytics.an_raw_events.role is 'Роль в сессии.';
comment on column analytics.an_raw_events.logical_request_id is 'Логический идентификатор запроса (связь с an_requests).';
comment on column analytics.an_raw_events.physical_call_id is 'Физический идентификатор вызова.';
comment on column analytics.an_raw_events.retry_index is 'Индекс попытки повтора.';
comment on column analytics.an_raw_events.model is 'Идентификатор модели.';
comment on column analytics.an_raw_events.endpoint is 'Идентификатор эндпоинта.';
comment on column analytics.an_raw_events.origin is 'Происхождение: live | probe | benchmark.';
comment on column analytics.an_raw_events.outcome is 'Исход события.';
comment on column analytics.an_raw_events.error_class is 'Класс ошибки (если unsuccessful).';

alter table analytics.an_raw_events enable row level security;

-- ---------- an_requests — запросы (модель, эндпоинт, типы, результат) ----------

create table if not exists analytics.an_requests (
  id bigserial primary key,
  logical_request_id text not null,
  project text not null,
  model text not null,
  endpoint text not null,
  request_type text,
  response_type text,
  started_at timestamptz,
  ended_at timestamptz,
  duration_ms bigint,
  tokens_in integer,
  tokens_out integer,
  outcome text,
  error_class text,
  created_at timestamptz not null default now(),
  constraint an_requests_uk unique (logical_request_id)
);

comment on table analytics.an_requests is 'Запросы к модели/эндпоинту: идентификатор запроса, модель, эндпоинт, типы, результат.';
comment on column analytics.an_requests.logical_request_id is 'Логический идентификатор запроса (связывает события an_raw_events).';
comment on column analytics.an_requests.project is 'Проект для изоляции RLS.';
comment on column analytics.an_requests.model is 'Идентификатор модели.';
comment on column analytics.an_requests.endpoint is 'Идентификатор эндпоинта.';
comment on column analytics.an_requests.request_type is 'Тип запроса.';
comment on column analytics.an_requests.response_type is 'Тип ответа.';
comment on column analytics.an_requests.started_at is 'Время начала запроса.';
comment on column analytics.an_requests.ended_at is 'Время окончания запроса.';
comment on column analytics.an_requests.duration_ms is 'Длительность запроса (мс).';
comment on column analytics.an_requests.tokens_in is 'Входящие токены.';
comment on column analytics.an_requests.tokens_out is 'Исходящие токены.';
comment on column analytics.an_requests.outcome is 'Исход запроса.';
comment on column analytics.an_requests.error_class is 'Класс ошибки (если unsuccessful).';

alter table analytics.an_requests enable row level security;

-- ---------- an_attempts — попытки (задача, исполнитель, статус, токены, время) ----------

create table if not exists analytics.an_attempts (
  id bigserial primary key,
  attempt_id text not null,
  project text not null,
  task_id text,
  task_revision text,
  executor text,
  status text not null,
  attempt_no integer not null default 1,
  retry_index integer not null default 0,
  origin text not null default 'live' check (origin in ('live', 'probe', 'benchmark')),
  started_at timestamptz,
  ended_at timestamptz,
  duration_ms bigint,
  tokens_in integer,
  tokens_out integer,
  model text,
  endpoint text,
  session_id text,
  outcome text,
  error_class text,
  created_at timestamptz not null default now(),
  constraint an_attempts_uk unique (attempt_id)
);

comment on table analytics.an_attempts is 'Попытки исполнения: задача, исполнитель, статус, токены, время.';
comment on column analytics.an_attempts.attempt_id is 'Идентификатор попытки.';
comment on column analytics.an_attempts.project is 'Проект для изоляции RLS.';
comment on column analytics.an_attempts.task_id is 'Связанная задача.';
comment on column analytics.an_attempts.task_revision is 'Ревизия задачи.';
comment on column analytics.an_attempts.executor is 'Исполнитель.';
comment on column analytics.an_attempts.status is 'Статус попытки.';
comment on column analytics.an_attempts.attempt_no is 'Номер попытки в рамках задачи.';
comment on column analytics.an_attempts.retry_index is 'Индекс повтора.';
comment on column analytics.an_attempts.origin is 'live | probe | benchmark.';
comment on column analytics.an_attempts.started_at is 'Время начала попытки.';
comment on column analytics.an_attempts.ended_at is 'Время окончания попытки.';
comment on column analytics.an_attempts.duration_ms is 'Длительность попытки (мс).';
comment on column analytics.an_attempts.tokens_in is 'Входящие токены.';
comment on column analytics.an_attempts.tokens_out is 'Исходящие токены.';
comment on column analytics.an_attempts.model is 'Идентификатор модели.';
comment on column analytics.an_attempts.endpoint is 'Идентификатор эндпоинта.';
comment on column analytics.an_attempts.session_id is 'Сессия попытки.';
comment on column analytics.an_attempts.outcome is 'Исход попытки.';
comment on column analytics.an_attempts.error_class is 'Класс ошибки (если unsuccessful).';

alter table analytics.an_attempts enable row level security;

-- ---------- an_sessions — сессии (роль, связь с задачей/попыткой) ----------

create table if not exists analytics.an_sessions (
  id bigserial primary key,
  session_id text not null,
  project text not null,
  role text,
  task_id text,
  attempt_id text,
  parent_session_id text,
  started_at timestamptz,
  ended_at timestamptz,
  status text,
  created_at timestamptz not null default now(),
  constraint an_sessions_uk unique (session_id)
);

comment on table analytics.an_sessions is 'Сессии: роль, связь с задачей и попыткой.';
comment on column analytics.an_sessions.session_id is 'Идентификатор сессии.';
comment on column analytics.an_sessions.project is 'Проект для изоляции RLS.';
comment on column analytics.an_sessions.role is 'Роль сессии.';
comment on column analytics.an_sessions.task_id is 'Связанная задача.';
comment on column analytics.an_sessions.attempt_id is 'Связанная попытка.';
comment on column analytics.an_sessions.parent_session_id is 'Родительская сессия.';
comment on column analytics.an_sessions.started_at is 'Время начала сессии.';
comment on column analytics.an_sessions.ended_at is 'Время окончания сессии.';
comment on column analytics.an_sessions.status is 'Статус сессии.';

alter table analytics.an_sessions enable row level security;

-- ---------- индексы базовых таблиц (фильтры + cursor-пагинация occurred_at, id) ----------

-- an_raw_events
create index if not exists an_raw_events_producer on analytics.an_raw_events (producer_id, occurred_at desc, id desc);
create index if not exists an_raw_events_project on analytics.an_raw_events (project, occurred_at desc, id desc);
create index if not exists an_raw_events_task on analytics.an_raw_events (task_id, occurred_at desc, id desc);
create index if not exists an_raw_events_attempt on analytics.an_raw_events (attempt_id, occurred_at desc, id desc);
create index if not exists an_raw_events_session on analytics.an_raw_events (session_id, occurred_at desc, id desc);
create index if not exists an_raw_events_model on analytics.an_raw_events (model, occurred_at desc, id desc);
create index if not exists an_raw_events_endpoint on analytics.an_raw_events (endpoint, occurred_at desc, id desc);
create index if not exists an_raw_events_event_type on analytics.an_raw_events (event_type, occurred_at desc, id desc);
create index if not exists an_raw_events_origin on analytics.an_raw_events (origin, occurred_at desc, id desc);
create index if not exists an_raw_events_outcome on analytics.an_raw_events (outcome, occurred_at desc, id desc);
create index if not exists an_raw_events_cursor on analytics.an_raw_events (occurred_at desc, id desc);
create index if not exists an_raw_events_logical_request on analytics.an_raw_events (logical_request_id);
create index if not exists an_raw_events_physical_call on analytics.an_raw_events (physical_call_id);

-- an_requests
create index if not exists an_requests_project on analytics.an_requests (project, started_at desc, id desc);
create index if not exists an_requests_model on analytics.an_requests (model, started_at desc, id desc);
create index if not exists an_requests_endpoint on analytics.an_requests (endpoint, started_at desc, id desc);
create index if not exists an_requests_outcome on analytics.an_requests (outcome, started_at desc, id desc);
create index if not exists an_requests_cursor on analytics.an_requests (started_at desc, id desc);

-- an_attempts
create index if not exists an_attempts_project on analytics.an_attempts (project, started_at desc, id desc);
create index if not exists an_attempts_task on analytics.an_attempts (task_id, started_at desc, id desc);
create index if not exists an_attempts_attempt on analytics.an_attempts (attempt_id);
create index if not exists an_attempts_executor on analytics.an_attempts (executor, started_at desc, id desc);
create index if not exists an_attempts_session on analytics.an_attempts (session_id, started_at desc, id desc);
create index if not exists an_attempts_status on analytics.an_attempts (status, started_at desc, id desc);
create index if not exists an_attempts_model on analytics.an_attempts (model, started_at desc, id desc);
create index if not exists an_attempts_origin on analytics.an_attempts (origin, started_at desc, id desc);
create index if not exists an_attempts_cursor on analytics.an_attempts (started_at desc, id desc);

-- an_sessions
create index if not exists an_sessions_project on analytics.an_sessions (project, started_at desc, id desc);
create index if not exists an_sessions_session on analytics.an_sessions (session_id);
create index if not exists an_sessions_task on analytics.an_sessions (task_id, started_at desc, id desc);
create index if not exists an_sessions_attempt on analytics.an_sessions (attempt_id, started_at desc, id desc);
create index if not exists an_sessions_role on analytics.an_sessions (role, started_at desc, id desc);
create index if not exists an_sessions_cursor on analytics.an_sessions (started_at desc, id desc);
