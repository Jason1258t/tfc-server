import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from './util.mjs';

export const queueHeader = 'x-tfc-panel-queue';
const operations = ['enqueue', 'withdraw', 'requeue', 'reorder'];
const fail = (status = 409) => {
  throw new HttpError(status, 'Команда очереди отклонена');
};
const exact = (value, keys) =>
  value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === keys;

export function queuePolicy(env) {
  const {
    PACK_PANEL_QUEUE_TOKEN_SHA256: hash,
    PACK_PANEL_QUEUE_UID: uid,
    PACK_PANEL_QUEUE_PROJECT: project,
    PACK_PANEL_QUEUE_ACTIONS: list,
  } = env;
  if (hash === undefined) return null;
  const actions = list?.split(',');
  if (
    !/^[a-f0-9]{64}$/.test(hash) ||
    !uid ||
    !/^[-A-Za-z0-9_]{1,128}$/.test(uid) ||
    !project ||
    !/^[-A-Za-z0-9_.]{1,40}$/.test(project) ||
    !actions?.every((a) => operations.includes(a))
  )
    throw Error('Неверные ограничения команд очереди');
  return {
    uid,
    project,
    actions,
    authorize(req) {
      if (req.method !== 'POST' || req.url !== '/task-queue/v1/commands') fail(404);
      const keys = req.headersDistinct[queueHeader];
      const token = /^Bearer (tfcq_[A-Za-z0-9_-]{43})$/.exec(keys?.[0])?.[1];
      if (
        !token ||
        keys.length !== 1 ||
        !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(hash, 'hex'))
      )
        fail(403);
      if (env.PACK_OCW_LEGACY_MODE !== 'closed') fail();
    },
  };
}

export function executeQueueCommand(
  command,
  policy,
  { db, tx, getTask, launch, scopedReconciliation, updateTask, reorderQueue, isWorker, addNote },
) {
  if (!policy || !exact(command, 'action,actor,commandId,project,tasks')) fail(400);
  const { actor, action, commandId, project, tasks } = command;
  if (actor !== policy.uid || project !== policy.project) fail(403);
  if (!operations.includes(action)) fail(422);
  if (!policy.actions.includes(action)) fail(403);
  if (
    typeof commandId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commandId) ||
    !Array.isArray(tasks) ||
    tasks.length < 1 ||
    tasks.length > 200 ||
    (action !== 'reorder' && tasks.length !== 1)
  )
    fail(400);
  const rows = tasks.map((row) => {
    if (
      !exact(row, 'expectedGeneration,expectedRev,id') ||
      !Number.isSafeInteger(row.id) ||
      row.id < 1 ||
      !Number.isSafeInteger(row.expectedRev) ||
      row.expectedRev < 1 ||
      !Number.isSafeInteger(row.expectedGeneration) ||
      row.expectedGeneration < 0
    )
      fail(400);
    return [row.id, row.expectedRev, row.expectedGeneration];
  });
  const ids = rows.map(([id]) => id);
  if (new Set(ids).size !== ids.length) fail(400);
  const binding = JSON.stringify([actor, action, project, rows]);
  return tx(() => {
    db.exec(
      'create table if not exists panel_queue_receipts(command_id text primary key,binding text not null,result text not null)',
    );
    const saved = db.prepare('select * from panel_queue_receipts where command_id=?').get(commandId);
    if (saved) {
      if (saved.binding !== binding) fail();
      return { ...JSON.parse(saved.result), replayed: true };
    }
    const by = 'firebase:' + actor;
    for (const [id, rev, generation] of rows) {
      const t = getTask(id);
      if (t.project !== project) fail(403);
      if (
        t.rev !== rev ||
        t.queue_generation !== generation ||
        !t.worker_may_take ||
        t.claim_id !== null ||
        t.claim_expires_at !== null ||
        t.claim_ttl !== null ||
        scopedReconciliation?.reserved(id)
      )
        fail();
      launch.available(id);
      if (action === 'enqueue' || action === 'requeue') {
        if (
          !['todo', 'backlog'].includes(t.status) ||
          t.assignee ||
          t.queued_at !== null ||
          generation > 0 !== (action === 'requeue')
        )
          fail();
      } else if (t.status !== 'queued' || !isWorker(t.assignee) || generation < 1 || !t.queued_at) fail();
    }
    if (action === 'reorder') reorderQueue({ ids });
    else {
      const withdraw = action === 'withdraw';
      if (
        withdraw &&
        db
          .prepare(
            "select 1 from links l join tasks t on l.target='#'||t.id where l.kind='blocks' and l.source=? and t.status='queued'",
          )
          .get('#' + ids[0])
      )
        fail();
      updateTask(
        ids[0],
        { baseRev: rows[0][1], status: withdraw ? 'todo' : 'queued', ...(withdraw && { workerMayTake: false }) },
        by,
      );
    }
    const result = {
      commandId,
      action,
      actor,
      project,
      replayed: false,
      tasks: ids.map((id) => {
        const t = getTask(id);
        addNote.run(id, by, 'system', 'Команда очереди ' + action + ' ' + commandId, Date.now());
        return {
          id,
          rev: t.rev,
          queueGeneration: t.queue_generation,
          status: t.status,
          queuedAt: t.queued_at,
          workerMayTake: Boolean(t.worker_may_take),
        };
      }),
    };
    db.prepare('insert into panel_queue_receipts values(?,?,?)').run(commandId, binding, JSON.stringify(result));
    return result;
  }, true);
}
