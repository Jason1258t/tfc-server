-- TaskService v1: время в миллисекундах, workerMayTake и атомарная подготовка зависимостей.
alter table public.ts_tasks alter column claim_expires_at type bigint;
alter table public.ts_tasks alter column queued_at type bigint;
alter table public.ts_tasks alter column created_at type bigint;
alter table public.ts_tasks alter column updated_at type bigint;
alter table public.ts_tasks alter column done_at type bigint;
alter table public.ts_notes alter column created_at type bigint;
alter table public.ts_docs alter column created_at type bigint;
alter table public.ts_artifacts alter column uploaded_at type bigint;
alter table public.ts_idempotency alter column created_at type bigint;
alter table public.ts_idempotency alter column expires_at type bigint;
alter table public.ts_tasks add column if not exists worker_may_take boolean not null default true;

drop function if exists public.ts_claim(text, text, text, integer, integer, text, text, integer, integer, integer);
create or replace function public.ts_claim(
  p_id text,
  p_claim_id text,
  p_claim_holder text,
  p_claim_ttl integer,
  p_claim_expires_at bigint,
  p_state text,
  p_executor text,
  p_queued_at bigint,
  p_now bigint,
  p_expected_rev integer
)
returns setof ts_tasks language plpgsql as $$
begin
  return query
  update ts_tasks
  set
    executor = coalesce(p_executor, executor),
    state = p_state,
    claim_id = p_claim_id,
    claim_holder = p_claim_holder,
    claim_ttl = p_claim_ttl,
    claim_expires_at = p_claim_expires_at,
    queued_at = coalesce(p_queued_at, queued_at),
    updated_at = p_now,
    rev = rev + 1
  where id = p_id
    and rev = p_expected_rev
    and state in ('open', 'queued')
    and (claim_id is null or claim_expires_at < p_now)
  returning ts_tasks.*;
  return;
end;
$$;

drop function if exists public.ts_update_task(text, jsonb, integer, integer);
create or replace function public.ts_update_task(
  p_id text,
  p_changes jsonb,
  p_expected_rev integer,
  p_now bigint
)
returns setof ts_tasks language plpgsql as $$
begin
  return query
  update ts_tasks
  set
    title = coalesce((p_changes->>'title')::text, title),
    body = coalesce((p_changes->>'body')::text, body),
    kind = coalesce((p_changes->>'kind')::text, kind),
    area = coalesce(nullif(p_changes->>'area', '')::text, area),
    priority = coalesce((p_changes->>'priority')::integer, priority),
    project = coalesce(nullif(p_changes->>'project', '')::text, project),
    executor = coalesce(nullif(p_changes->>'executor', '')::text, executor),
    state = coalesce((p_changes->>'state')::text, state),
    claim_id = coalesce(nullif(p_changes->>'claim_id', '')::text, claim_id),
    claim_holder = coalesce(nullif(p_changes->>'claim_holder', '')::text, claim_holder),
    claim_ttl = coalesce((p_changes->>'claim_ttl')::integer, claim_ttl),
    claim_expires_at = coalesce((p_changes->>'claim_expires_at')::bigint, claim_expires_at),
    queued_at = coalesce((p_changes->>'queued_at')::bigint, queued_at),
    updated_at = p_now,
    done_at = coalesce((p_changes->>'done_at')::bigint, done_at),
    result = coalesce(nullif(p_changes->>'result', '')::text, result),
    author = coalesce((p_changes->>'author')::text, author),
    depends_on = coalesce((p_changes->>'depends_on')::text, depends_on),
    checklist = coalesce((p_changes->>'checklist')::text, checklist),
    docs = coalesce((p_changes->>'docs')::text, docs),
    artifacts = coalesce((p_changes->>'artifacts')::text, artifacts),
    worker_may_take = coalesce((p_changes->>'worker_may_take')::boolean, worker_may_take),
    rev = rev + 1
  where id = p_id
    and rev = p_expected_rev
  returning ts_tasks.*;
  return;
end;
$$;

drop function if exists public.ts_clear_claim_fields(text, text, integer, integer, integer, text);
create or replace function public.ts_clear_claim_fields(
  p_id text,
  p_state text,
  p_now bigint,
  p_rev integer,
  p_done_at bigint,
  p_result text
)
returns setof ts_tasks language plpgsql as $$
begin
  return query
  update ts_tasks
  set
    claim_id = null,
    claim_holder = null,
    claim_ttl = null,
    claim_expires_at = null,
    state = p_state,
    updated_at = p_now,
    done_at = coalesce(p_done_at, done_at),
    result = coalesce(p_result, result),
    rev = rev + 1
  where id = p_id
    and rev = p_rev
  returning ts_tasks.*;
  return;
end;
$$;

drop function if exists public.ts_expire_stale_claims(integer);
create or replace function public.ts_expire_stale_claims(p_now bigint)
returns table (id text, claim_id text, claim_holder text) language plpgsql as $$
begin
  return query
  update ts_tasks
  set
    claim_id = null,
    claim_holder = null,
    claim_ttl = null,
    claim_expires_at = null,
    state = 'open',
    updated_at = p_now,
    rev = rev + 1
  where state in ('claimed', 'in-progress')
    and claim_expires_at is not null
    and claim_expires_at < p_now
  returning ts_tasks.id, ts_tasks.claim_id, ts_tasks.claim_holder;
end;
$$;

drop function if exists public.ts_reset_claims_on_start(integer);
create or replace function public.ts_reset_claims_on_start(p_now bigint)
returns integer language plpgsql as $$
declare
  cnt integer;
begin
  update ts_tasks
  set
    claim_id = null,
    claim_holder = null,
    claim_ttl = null,
    claim_expires_at = null,
    state = 'open',
    updated_at = p_now,
    rev = rev + 1
  where state in ('claimed', 'in-progress');

  get diagnostics cnt = row_count;
  return cnt;
end;
$$;

drop function if exists public.ts_insert_note(text, text, text, text, integer);
create or replace function public.ts_insert_note(
  p_task_id text,
  p_kind text,
  p_author text,
  p_text text,
  p_created_at bigint
)
returns bigint language plpgsql as $$
declare
  new_id bigint;
begin
  insert into ts_notes (task_id, kind, author, text, created_at)
  values (p_task_id, p_kind, p_author, p_text, p_created_at)
  returning id into new_id;
  return new_id;
end;
$$;

drop function if exists public.ts_idempotency_get(text);
create or replace function public.ts_idempotency_get(p_key text)
returns setof ts_idempotency language sql as $$
  select * from ts_idempotency where key = p_key;
$$;

drop function if exists public.ts_idempotency_put(text, text, text, text, integer, integer);
create or replace function public.ts_idempotency_put(
  p_key text,
  p_operation text,
  p_task_id text,
  p_result text,
  p_created_at bigint,
  p_expires_at bigint
)
returns setof ts_idempotency language plpgsql as $$
begin
  insert into ts_idempotency (key, operation, task_id, result, created_at, expires_at)
  values (p_key, p_operation, p_task_id, p_result, p_created_at, p_expires_at)
  on conflict (key) do update set
    operation = excluded.operation,
    task_id = excluded.task_id,
    result = excluded.result,
    created_at = excluded.created_at,
    expires_at = excluded.expires_at;
  return query select * from ts_idempotency where key = p_key;
end;
$$;

drop function if exists public.ts_create_task(text, text, text, text, text, integer, text, text, text, integer, text, text, text, text, text, integer, integer, integer);
create or replace function public.ts_create_task(
  p_id text,
  p_title text,
  p_body text,
  p_kind text,
  p_area text,
  p_priority integer,
  p_project text,
  p_executor text,
  p_state text,
  p_rev integer,
  p_author text,
  p_depends_on text,
  p_checklist text,
  p_docs text,
  p_artifacts text,
  p_created_at bigint,
  p_updated_at bigint,
  p_queued_at bigint,
  p_worker_may_take boolean default true
)
returns setof ts_tasks language plpgsql as $$
begin
  insert into ts_tasks (
    id, title, body, kind, area, priority, project, executor, state, rev,
    claim_id, claim_holder, claim_ttl, claim_expires_at, queued_at,
    created_at, updated_at, done_at, result, author,
    depends_on, checklist, docs, artifacts, worker_may_take
  ) values (
    p_id, p_title, p_body, p_kind, p_area, p_priority, p_project, p_executor, p_state, p_rev,
    null, null, null, null, p_queued_at,
    p_created_at, p_updated_at, null, null, p_author,
    p_depends_on, p_checklist, p_docs, p_artifacts, p_worker_may_take
  );
  return query select * from ts_tasks where id = p_id;
end;
$$;

drop function if exists public.ts_insert_doc(text, text, text, text, text, integer);
create or replace function public.ts_insert_doc(
  p_task_id text,
  p_title text,
  p_type text,
  p_url text,
  p_author text,
  p_created_at bigint
)
returns setof ts_docs language sql as $$
  insert into ts_docs (task_id, title, type, url, author, created_at)
  values (p_task_id, p_title, p_type, p_url, p_author, p_created_at)
  returning *;
$$;

drop function if exists public.ts_insert_artifact(text, text, text, text, text, integer, integer, text);
create or replace function public.ts_insert_artifact(
  p_task_id text,
  p_file_id text,
  p_name text,
  p_mime text,
  p_sha256 text,
  p_size integer,
  p_uploaded_at bigint,
  p_author text
)
returns setof ts_artifacts language sql as $$
  insert into ts_artifacts (task_id, file_id, name, mime, sha256, size, uploaded_at, author)
  values (p_task_id, p_file_id, p_name, p_mime, p_sha256, p_size, p_uploaded_at, p_author)
  returning *;
$$;

-- Блокировка таблицы исключает конкурентную запись любого RPC/REST-писателя.
create or replace function public.ts_prepare_dependencies(
  p_id text, p_executor text default null, p_projects text[] default null,
  p_expected_rev integer default null, p_idempotency_key text default null,
  p_now bigint default (extract(epoch from clock_timestamp()) * 1000)::bigint
) returns jsonb language plpgsql set search_path = public as $$
declare
  task ts_tasks%rowtype;
  cached ts_idempotency%rowtype;
  stack_ids text[] := array[p_id];
  stack_exit boolean[] := array[false];
  visiting text[] := '{}';
  visited text[] := '{}';
  chain text[] := '{}';
  head text[];
  task_id text;
  dep text;
  exiting boolean;
  idx integer;
  base bigint;
  result jsonb;
begin
  lock table ts_tasks, ts_idempotency in share row exclusive mode;
  if p_idempotency_key is not null then
    select * into cached from ts_idempotency where key = p_idempotency_key and expires_at > p_now;
    if found then
      if cached.task_id <> p_id or cached.operation <> 'prepareDependencies' then
        raise sqlstate 'PT409' using message = 'Ключ идемпотентности занят другой операцией';
      end if;
      return cached.result::jsonb;
    end if;
  end if;
  select * into task from ts_tasks where id = p_id;
  if not found then raise sqlstate 'PT404' using message = 'Задача не найдена'; end if;
  if p_expected_rev is not null and task.rev <> p_expected_rev then
    raise sqlstate 'PT409' using message = 'REVISION_CONFLICT: задача изменилась';
  end if;
  if task.state <> 'queued' then raise sqlstate 'PT409' using message = 'Цель не в очереди'; end if;
  while cardinality(stack_ids) > 0 loop
    idx := cardinality(stack_ids);
    task_id := stack_ids[idx]; exiting := stack_exit[idx];
    stack_ids := stack_ids[1:idx-1]; stack_exit := stack_exit[1:idx-1];
    if exiting then
      visiting := array_remove(visiting, task_id);
      visited := array_append(visited, task_id);
      chain := array_append(chain, task_id);
      continue;
    end if;
    if task_id = any(visiting) then raise sqlstate 'PT409' using message = 'Цикл зависимостей у #' || task_id; end if;
    if task_id = any(visited) then continue; end if;
    select * into task from ts_tasks where id = task_id;
    if not found then raise sqlstate 'PT409' using message = 'Зависимость отсутствует: ' || task_id; end if;
    if task.state in ('finished', 'done') then continue; end if;
    if p_projects is not null and task.project is not null and not (task.project = any(p_projects)) then
      raise sqlstate 'PT409' using message = 'Проект недоступен: ' || task.project;
    end if;
    if not task.worker_may_take then raise sqlstate 'PT409' using message = 'Воркеру запрещено брать #' || task_id; end if;
    if task.state in ('dropped','claimed','in-progress','review') then
      raise sqlstate 'PT409' using message = 'Предшественник недоступен: ' || task_id;
    end if;
    if p_executor is not null and task.executor is not null and task.executor <> p_executor then
      raise sqlstate 'PT409' using message = 'Задача адресована другому исполнителю: ' || task_id;
    end if;
    visiting := array_append(visiting, task_id);
    stack_ids := array_append(stack_ids, task_id); stack_exit := array_append(stack_exit, true);
    -- Стек LIFO: обратный обход сохраняет порядок dependsOn.
    for dep in select value from jsonb_array_elements_text(task.depends_on::jsonb) with ordinality as deps(value, pos) order by pos desc loop
      stack_ids := array_append(stack_ids, dep); stack_exit := array_append(stack_exit, false);
    end loop;
  end loop;
  select array_agg(id order by queued_at, id) into head from
    (select id, queued_at from ts_tasks where state = 'queued' order by queued_at, id limit cardinality(chain)) q;
  result := jsonb_build_object('ids', to_jsonb(chain), 'changed', head is distinct from chain);
  if head is distinct from chain then
    select least(p_now, coalesce(min(queued_at), p_now)) - cardinality(chain) into base from ts_tasks where state = 'queued';
    update ts_tasks t set state = 'queued', queued_at = base + c.pos - 1, updated_at = p_now, rev = rev + 1
      from unnest(chain) with ordinality c(id, pos) where t.id = c.id;
  end if;
  if p_idempotency_key is not null then
    perform ts_idempotency_put(p_idempotency_key, 'prepareDependencies', p_id, result::text, p_now, p_now + 86400000);
  end if;
  return result;
end;
$$;

-- Новые Supabase проекты больше не получают неявные grants для public.
-- Data API и SECURITY INVOKER RPC доступны серверной роли по явному allowlist.
grant select, insert, update on table public.ts_tasks, public.ts_idempotency to service_role;
grant select, insert on table public.ts_notes, public.ts_docs, public.ts_artifacts to service_role;
grant select on table public.ts_meta to service_role;
grant usage on sequence public.ts_notes_id_seq, public.ts_docs_id_seq, public.ts_artifacts_id_seq to service_role;

-- RPC доступны только серверу; прямой браузерный вызов не обходит OCW API.
do $$ declare f record; begin
  for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname like 'ts\_%' escape '\' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.signature);
    execute format('grant execute on function %s to service_role', f.signature);
  end loop;
end $$;
update ts_meta set value = '2' where key = 'schema_version';
