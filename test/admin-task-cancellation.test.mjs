import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDev } from '../pack-server/lib/dev.mjs';
import { openOrdinaryLaunch } from '../pack-server/lib/ordinary-launch.mjs';

const admin = { id: 'key-1', name: 'Администратор', role: 'admin', via: 'key' };
const siteAdmin = { id: 'firebase-user', name: 'Хост', role: 'admin', via: 'site', player: true };
const player = { id: 'player-user', name: 'Игрок', role: 'player', via: 'site', player: true };
const worker = { id: 'worker-key', name: 'ocworker', role: 'worker', via: 'key' };
const p = new URLSearchParams();
const fixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-cancellation-'));
  const connections = [];
  t.after(() => {
    for (const c of connections.reverse()) c.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const dev = openDev(dir);
    connections.push(dev);
    return dev;
  };
  const first = open();
  const db = new DatabaseSync(join(dir, 'dev.db'));
  connections.push(db);
  openOrdinaryLaunch(db, true);
  // Точная структура столбцов guard, синтетические записи без настоящих отправок или ключей.
  db.exec(`create table engineering_registration(admission_id text primary key,task_id integer,claim text, state text,expected_rev integer, project text,generation integer);
    create table engineering_registration_start_marker(task_id integer,claim text);
    create trigger engineering_registration_task_guard before update of status,rev on tasks
      when exists(select 1 from engineering_registration where task_id=old.id and state<>'released')
      begin select raise(abort,'OCW_REGISTRATION_HELD'); end;
    create trigger engineering_registration_task_delete before delete on tasks
      when exists(select 1 from engineering_registration where task_id=old.id and state<>'released')
      begin select raise(abort,'OCW_REGISTRATION_HELD'); end;
    drop trigger ordinary_launch_guard_owner;
    create trigger ordinary_launch_guard_owner before update of status,assignee on tasks
      when exists(select 1 from ordinary_launch where task_id=old.id and closed is null)
      begin select raise(abort,'OCW_ACTIVE_LAUNCH'); end;
    create table if not exists worker_reconcile_control(task_id integer,start_identity text,principal text,claim_digest text,completion_id text,intent_digest text,expires_at integer,revoked_at integer,primary key(task_id,start_identity));`);
  return { db, first, open };
};
const create = async (dev, status) =>
  (await dev.route('POST', ['tasks'], p, { title: 'фикстура', project: 'test', status, workerMayTake: true }, admin))[1]
    .task;
const cancel = (dev, task, who, extra = {}) =>
  dev.route(
    'PATCH',
    ['tasks', String(task.id)],
    p,
    { status: 'dropped', baseRev: task.rev, by: 'Поддельный ник', ...extra },
    who,
  );
const register = (db, task) =>
  db
    .prepare('insert into engineering_registration values(?,?,?,?,?,?,?)')
    .run('r' + task.id, task.id, 'claim' + task.id, 'ready', task.rev, task.project, task.queueGeneration);
const launch = (db, task, revoked) => {
  db.prepare('insert into ordinary_launch values(?,?,?,?,?,?,?)').run(
    task.id,
    'claim' + task.id,
    worker.id,
    'inv' + task.id,
    '{}',
    123,
    null,
  );
  db.prepare('insert into worker_reconcile_control values(?,?,?,?,?,?,?,?)').run(
    task.id,
    'claim' + task.id,
    worker.id,
    'digest',
    null,
    null,
    null,
    revoked,
  );
};

test('админ сайта отменяет queued с сохранением инженерной регистрации; старый guard мигрирует без снятия защиты', async (t) => {
  const { db, first, open } = fixture(t);
  const task = await create(first, 'queued');
  register(db, task);
  await assert.rejects(
    first.route('PATCH', ['tasks', String(task.id)], p, { status: 'todo', baseRev: task.rev }, admin),
    { status: 409 },
  );
  const current = open();
  const before = db.prepare('select * from engineering_registration').all();
  for (const who of [player, worker, { ...siteAdmin, player: false }])
    await assert.rejects(cancel(current, task, who), { status: 403 });
  await assert.rejects(cancel(current, task, siteAdmin, { baseRev: task.rev - 1 }), { status: 409 });
  await assert.rejects(cancel(current, task, siteAdmin, { title: 'изменение' }), { status: 400 });
  assert.equal(db.prepare('select count(*) n from admin_task_cancellation').get().n, 0);
  const [status, { task: after, notes }] = await cancel(current, task, siteAdmin);
  assert.equal(status, 200);
  assert.equal(after.status, 'dropped');
  assert.equal(after.rev, task.rev + 1);
  assert.equal(after.workerMayTake, false);
  assert.equal(after.queuedAt, null);
  assert.equal(after.queueGeneration, task.queueGeneration);
  assert.deepEqual(db.prepare('select * from engineering_registration').all(), before);
  assert.throws(
    () => db.prepare('insert into task_admissions values(?,?,?,?)').run('claim' + task.id, task.id, 'digest', 1),
    /OCW_CANCEL_FENCED/,
  );
  assert.throws(
    () =>
      db
        .prepare('insert into ordinary_launch values(?,?,?,?,?,?,?)')
        .run(task.id, 'claim' + task.id, worker.id, 'inv' + task.id, '{}', 0, null),
    /OCW_CANCEL_FENCED/,
  );
  assert.equal(db.prepare('select actor_id from admin_task_cancellation').get().actor_id, siteAdmin.id);
  assert.ok(notes.some((n) => n.author === siteAdmin.name && n.text.includes('Физическое освобождение')));
  const list = (await current.route('GET', ['tasks'], new URLSearchParams({ status: 'queued' }), null, admin))[1];
  assert.ok(!list.tasks.some((x) => x.id === task.id));
  await assert.rejects(current.route('POST', ['tasks', String(task.id), 'requeue'], p, {}, admin), { status: 409 });
  assert.throws(
    () => db.prepare("update tasks set status='todo',rev=rev+1 where id=?").run(task.id),
    /OCW_REGISTRATION_HELD/,
  );
  assert.throws(() => db.prepare('delete from tasks where id=?').run(task.id), /OCW_REGISTRATION_HELD/);
  assert.throws(() => db.exec('delete from admin_task_cancellation'), /OCW_CANCEL_IMMUTABLE/);
  const reopened = open();
  assert.equal(reopened.getTask(task.id).status, 'dropped');
  await assert.rejects(cancel(reopened, task, siteAdmin), { status: 409 });
});

test('doing: действующий допуск запрещает отмену; отозванный можно отменить без закрытия допуска', async (t) => {
  const { db, first, open } = fixture(t);
  const task = await create(first, 'doing');
  register(db, task);
  launch(db, task, null);
  const current = open();
  await assert.rejects(cancel(current, task, admin), /Сначала остановите/);
  assert.equal(db.prepare('select count(*) n from admin_task_cancellation').get().n, 0);
  db.prepare('update worker_reconcile_control set revoked_at=456 where task_id=?').run(task.id);
  const before = ['ordinary_launch', 'engineering_registration', 'worker_reconcile_control'].map((name) =>
    db.prepare('select * from ' + name).all(),
  );
  const [code, { task: after }] = await cancel(current, task, admin);
  assert.throws(
    () => db.prepare('update ordinary_launch set consumed=999 where task_id=?').run(task.id),
    /OCW_CANCEL_FENCED/,
  );
  assert.equal(code, 200);
  assert.equal(after.status, 'dropped');
  assert.deepEqual(
    ['ordinary_launch', 'engineering_registration', 'worker_reconcile_control'].map((name) =>
      db.prepare('select * from ' + name).all(),
    ),
    before,
  );
  assert.throws(
    () => db.prepare("update tasks set status='doing',rev=rev+1 where id=?").run(task.id),
    /OCW_(ACTIVE_LAUNCH|REGISTRATION_HELD)/,
  );
  // Соседняя карточка не меняет статус ни при отмене, ни при рестарте.
  const other = await create(current, 'queued');
  register(db, other);
  assert.equal(current.getTask(other.id).status, 'queued');
  await assert.rejects(
    current.route('PATCH', ['tasks', String(other.id)], p, { status: 'todo', baseRev: other.rev }, admin),
    { status: 409 },
  );
});
