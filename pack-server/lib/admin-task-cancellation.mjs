import { HttpError } from './util.mjs';
import { isExecutorControlAdmin } from './dev-worker.mjs';

// Оператор отменяет карточку, а не утверждает, что попытка освобождена.
// Журнал сохраняет прежнюю идентичность; никакая квитанция запуска не переписывается.
export function openAdminCancellationLedger(db) {
  db.exec(`create table if not exists admin_task_cancellation (
    task_id integer not null, from_rev integer not null, from_status text not null,
    generation integer not null, actor_id text not null, actor_name text not null,
    actor_via text not null, registration_id text, registration_claim text, launch_claim text, cancelled_at integer not null,
    primary key(task_id, from_rev));
    create trigger if not exists admin_task_cancellation_no_update before update on admin_task_cancellation
    begin select raise(abort,'OCW_CANCEL_IMMUTABLE'); end;
    create trigger if not exists admin_task_cancellation_no_delete before delete on admin_task_cancellation
    begin select raise(abort,'OCW_CANCEL_IMMUTABLE'); end;`);
  for (const [table, event, claim, suffix] of [
    ['task_admissions', 'insert', 'identity', 'admission'],
    ['worker_start_receipt', 'insert', 'identity', 'start'],
    ['worker_start_receipt', 'update of identity', 'identity', 'start_update'],
    ['ordinary_launch', 'insert', 'claim', 'launch'],
    ['ordinary_launch', 'update of consumed', 'claim', 'consume'],
  ]) {
    if (!hasTable(db, table)) continue;
    db.exec(`create trigger if not exists admin_cancellation_fence_${suffix} before ${event} on ${table}
      when exists(select 1 from admin_task_cancellation c where c.task_id=new.task_id
        and new.${claim} in (c.registration_claim,c.launch_claim))
      begin select raise(abort,'OCW_CANCEL_FENCED'); end`);
  }
}

// Только один точный переход, разрешённый записью из админского маршрута в той же транзакции.
// Нельзя менять исполнителя, ветку, проект, claim, чек-лист или другие данные под видом отмены.
export const adminCancellationTransition = `(
  old.status in ('queued','doing','review') and new.status='dropped' and new.rev=old.rev+1
  and new.queued_at is null and new.worker_may_take=0
  and ${['id', 'title', 'body', 'kind', 'area', 'priority', 'assignee', 'branch', 'project', 'checklist', 'author', 'created_at', 'queue_generation', 'legacy', 'report_gaps', 'claim_id', 'claim_ttl', 'claim_expires_at'].map((key) => `new.${key} is old.${key}`).join(' and ')}
  and exists(select 1 from admin_task_cancellation c where c.task_id=old.id and c.from_rev=old.rev
    and c.from_status=old.status and c.generation=old.queue_generation
    and c.cancelled_at=new.updated_at and c.cancelled_at=new.done_at)
)`;

// Старые БД уже содержат постоянные триггеры. Заменяем только конкретное определение
// атомарно, без окна между DROP и CREATE для соседних соединений.
export function installCancellationAwareGuard(db, name, definition) {
  const read = db.prepare("select sql from sqlite_master where type='trigger' and name=?");
  if (read.get(name)?.sql.includes('admin_task_cancellation c')) return;
  db.exec('begin immediate');
  try {
    if (!read.get(name)?.sql.includes('admin_task_cancellation c')) {
      db.exec(`drop trigger if exists ${name}; ${definition}`);
    }
    db.exec('commit');
  } catch (error) {
    db.exec('rollback');
    throw error;
  }
}

export const engineeringCancellationGuard = `create trigger engineering_registration_task_guard before update of status,project,queue_generation,branch,assignee,claim_id,claim_ttl,claim_expires_at,worker_may_take,queued_at,rev on tasks
 when exists(select 1 from engineering_registration r where r.task_id=old.id and r.state<>'released' and not (
   (r.state='ready' and old.status='queued' and new.status='doing' and old.rev=r.expected_rev and new.rev=old.rev+1 and new.project=r.project
    and new.queue_generation=r.generation and new.assignee='ocworker' and exists(select 1 from engineering_registration_start_marker m where m.task_id=r.task_id and m.claim=r.claim))
   or (old.status='doing' and new.status in ('todo','review') and new.rev=old.rev+1 and new.project=r.project and new.queue_generation=r.generation
    and exists(select 1 from ordinary_launch l where l.task_id=r.task_id and l.claim=r.claim and l.closed in ('committed','stopped')))
 )) and not ${adminCancellationTransition}
 begin select raise(abort,'OCW_REGISTRATION_HELD'); end;`;

export function upgradeEngineeringCancellationGuard(db) {
  if (hasTable(db, 'engineering_registration'))
    installCancellationAwareGuard(db, 'engineering_registration_task_guard', engineeringCancellationGuard);
}

const hasTable = (db, name) => !!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name);
export function heldWorkerAttempt(db, id) {
  const launch = hasTable(db, 'ordinary_launch')
    ? db.prepare('select claim,consumed from ordinary_launch where task_id=? and closed is null').get(id)
    : null;
  const registration = hasTable(db, 'engineering_registration')
    ? db
        .prepare("select admission_id,claim from engineering_registration where task_id=? and state<>'released'")
        .get(id)
    : null;
  return launch || registration ? { launch, registration } : null;
}

export function cancelHeldWorkerTask({ db, tx, getTask, checkRev, addNote }, id, body, who) {
  return tx(() => {
    const task = getTask(id);
    const hold = heldWorkerAttempt(db, task.id);
    if (!hold) return null;
    if (!isExecutorControlAdmin(who) || typeof who.id !== 'string' || !who.id || !who.name)
      throw new HttpError(403, 'Удержанную задачу может отменить только администратор');
    if (Object.keys(body).some((key) => !['status', 'baseRev', 'by'].includes(key)))
      throw new HttpError(400, 'Отмена удержанной задачи не может одновременно менять другие поля');
    checkRev(task, body.baseRev, `Задача #${task.id}`);
    if (task.status === 'dropped') return task.id;
    if (!['queued', 'doing', 'review'].includes(task.status))
      throw new HttpError(409, 'Отмену удержанной задачи нельзя применить к этому состоянию');
    const { launch, registration } = hold;
    // Допуск уже потреблён и контроллер ещё не отозван: карточка не является просто зависшей.
    // Не выдаём отмену за команду остановки действующего исполнения.
    if (launch?.consumed) {
      const control =
        hasTable(db, 'worker_reconcile_control') &&
        db
          .prepare('select revoked_at from worker_reconcile_control where task_id=? and start_identity=?')
          .get(task.id, launch.claim);
      if (!control?.revoked_at) throw new HttpError(409, 'Сначала остановите действующую попытку воркера');
    }
    const now = Date.now();
    db.prepare('insert into admin_task_cancellation values(?,?,?,?,?,?,?,?,?,?,?)').run(
      task.id,
      task.rev,
      task.status,
      task.queue_generation,
      who.id,
      who.name,
      who.via,
      registration?.admission_id ?? null,
      registration?.claim ?? null,
      launch?.claim ?? null,
      now,
    );
    const result = db
      .prepare(
        `update tasks set status='dropped', queued_at=null, worker_may_take=0,
      done_at=?, updated_at=?, rev=rev+1 where id=? and rev=?`,
      )
      .run(now, now, task.id, task.rev);
    if (result.changes !== 1) throw new HttpError(409, 'Задача изменилась после чтения');
    addNote.run(task.id, who.name, 'status', `${task.status} → dropped`, now);
    addNote.run(
      task.id,
      who.name,
      'note',
      'Администратор отменил удержанную карточку. Повторный запуск запрещён; регистрации, допуски и история сохранены. Физическое освобождение попытки не подтверждается этой отменой.',
      now,
    );
    return task.id;
  }, true);
}
