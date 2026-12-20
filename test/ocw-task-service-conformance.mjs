/**
 * TaskService v1 — conformance-тест профиля builtin/sqlite.
 * Прямое тестирование openTaskStore (node:sqlite, <DATA_DIR>/dev.db) —
 * встроенное хранилище задач OCW сервера, профиль builtin/sqlite.
 * Это официальный сценарий воспроизводимой приёмки из задачи #855.
 *
 * Запуск (из корня репозитория tfc-server):
 *   node test/ocw-task-service-conformance.mjs
 *
 * Выход: код 0 при 23/23, код 1 при любом провале.
 * Код репозитория и lockfile не изменяются. Supabase, TFC, сеть — не используются.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openTaskStore } from '../ocw-server/lib/task-store.mjs';
import { HttpError } from '../ocw-server/lib/util.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'ocw-task-conformance-'));
const store = openTaskStore(dataDir);
process.addListener('exit', () => {
  try {
    store.close();
  } catch {}
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

let total = 0;
let passed = 0;

await test('TaskService v1 builtin/sqlite conformance (23 проверки)', async (t) => {
  // ------------------------------------------------------------------ create
  await t.test('1. insertTask создаёт задачу: id, rev=1, state=open, все поля', () => {
    total++;
    const task = store.insertTask({
      id: 't1',
      title: 'Создать задачу',
      body: 'тело задачи',
      kind: 'feature',
      area: 'agents',
      priority: 2,
      project: 'tfc-server',
      executor: 'ocw-server',
      state: 'open',
      rev: 1,
      author: 'Codex',
    });
    assert.equal(task.id, 't1');
    assert.equal(task.rev, 1);
    assert.equal(task.state, 'open');
    assert.equal(task.title, 'Создать задачу');
    assert.equal(task.body, 'тело задачи');
    assert.equal(task.kind, 'feature');
    assert.equal(task.area, 'agents');
    assert.equal(task.priority, 2);
    assert.equal(task.project, 'tfc-server');
    assert.equal(task.executor, 'ocw-server');
    assert.equal(task.author, 'Codex');
    assert.deepEqual(task.dependsOn, []);
    assert.deepEqual(task.checklist, []);
    passed++;
  });

  await t.test('2. insertTask без title → HttpError 400', () => {
    total++;
    assert.throws(
      () => store.insertTask({ id: 't-x', author: 'Codex' }),
      (err) => err instanceof HttpError && err.status === 400,
      'ожидался HttpError 400 при отсутствии title',
    );
    passed++;
  });

  await t.test('3. insertTask с зависимостями dependsOn', () => {
    total++;
    store.insertTask({
      id: 't2',
      title: 'Зависимая',
      body: '',
      kind: 'fix',
      area: 'agents',
      priority: 1,
      project: 'tfc-server',
      executor: null,
      state: 'open',
      rev: 1,
      author: 'Codex',
      dependsOn: ['t1'],
    });
    const task = store.getTask('t2');
    assert.deepEqual(task.dependsOn, ['t1']);
    passed++;
  });

  // ------------------------------------------------------------------ read
  await t.test('4. getTask читает существующую задачу со всеми полями', () => {
    total++;
    const task = store.getTask('t1');
    assert.ok(task);
    assert.equal(task.id, 't1');
    assert.equal(task.rev, 1);
    assert.equal(task.title, 'Создать задачу');
    passed++;
  });

  await t.test('5. getTask для несуществующего id → null', () => {
    total++;
    assert.equal(store.getTask('нет-такого-id'), null);
    passed++;
  });

  // ------------------------------------------------------------------ list
  await t.test('6. listTasks без фильтра возвращает все задачи', async () => {
    total++;
    const list = await store.listTasks();
    assert.ok(list.length >= 2);
    const ids = new Set(list.map((t) => t.id));
    assert.ok(ids.has('t1') && ids.has('t2'));
    passed++;
  });

  await t.test('7. listTasks с фильтром state=open', async () => {
    total++;
    const list = await store.listTasks({ state: 'open' });
    assert.ok(list.every((t) => t.state === 'open'));
    assert.ok(list.some((t) => t.id === 't1'));
    passed++;
  });

  await t.test('8. listTasks с фильтром project=tfc-server', async () => {
    total++;
    const list = await store.listTasks({ project: 'tfc-server' });
    assert.ok(list.length >= 1);
    assert.ok(list.every((t) => t.project === 'tfc-server'));
    passed++;
  });

  // ------------------------------------------------------------------ update / revision
  await t.test('9. updateTask с правильным expectedRev: rev инкрементируется', () => {
    total++;
    const before = store.getTask('t1');
    const updated = store.updateTask('t1', { title: 'Обновлённый заголовок' }, before.rev);
    assert.equal(updated.rev, before.rev + 1);
    assert.equal(updated.title, 'Обновлённый заголовок');
    assert.notEqual(updated.updatedAt, before.updatedAt);
    passed++;
  });

  await t.test('10. updateTask со старым expectedRev → HttpError 409 REVISION_CONFLICT', () => {
    total++;
    assert.throws(
      () => store.updateTask('t1', { title: 'конфликт' }, 1),
      (err) => err instanceof HttpError && err.status === 409,
      'ожидался HttpError 409 при несовпадении ревизии',
    );
    passed++;
  });

  await t.test('11. revision через getTask: текущий rev после обновления', () => {
    total++;
    const task = store.getTask('t1');
    assert.equal(task.rev, 2); // был 1, после update в п.9 стал 2
    assert.ok(task.updatedAt);
    passed++;
  });

  // ------------------------------------------------------------------ queue
  await t.test('12. очередь: updateTask state=queued ставит queuedAt', () => {
    total++;
    const before = store.getTask('t1');
    const queued = store.updateTask('t1', { state: 'queued', queuedAt: Date.now() }, before.rev);
    assert.equal(queued.state, 'queued');
    assert.ok(queued.queuedAt);
    assert.equal(queued.rev, before.rev + 1);
    passed++;
  });

  // ------------------------------------------------------------------ claim / heartbeat / finish / release
  await t.test('13. claim: state=claimed, claimId установлен, rev инкрементируется', () => {
    total++;
    const before = store.getTask('t1');
    const now = Date.now();
    const claimed = store.claim(
      't1',
      {
        claimId: 'claim-abc',
        claimHolder: 'ocw-server',
        claimTtl: 600000,
        claimExpiresAt: now + 600000,
        executor: 'ocw-server',
      },
      now,
    );
    assert.equal(claimed.state, 'claimed');
    assert.equal(claimed.claimId, 'claim-abc');
    assert.equal(claimed.claimHolder, 'ocw-server');
    assert.equal(claimed.executor, 'ocw-server');
    assert.equal(claimed.rev, before.rev + 1);
    assert.ok(claimed.claimExpiresAt);
    passed++;
  });

  await t.test('14. heartbeat (claim с обновлёнными полями): claim продлён, rev +1', () => {
    total++;
    const before = store.getTask('t1');
    const now = Date.now();
    const heartbeated = store.claim(
      't1',
      {
        claimId: 'claim-abc',
        claimHolder: 'ocw-server',
        claimTtl: 600000,
        claimExpiresAt: now + 600000,
        executor: 'ocw-server',
      },
      now,
    );
    assert.equal(heartbeated.state, 'claimed');
    assert.equal(heartbeated.claimId, 'claim-abc');
    assert.equal(heartbeated.rev, before.rev + 1);
    assert.ok(heartbeated.claimExpiresAt === now + 600000);
    passed++;
  });

  await t.test('15. finish: clearClaimFields state=finished, claim очищен', () => {
    total++;
    const before = store.getTask('t1');
    const finished = store.clearClaimFields('t1', 'finished', Date.now(), before.rev, {
      doneAt: Date.now(),
      result: { status: 'ok' },
    });
    assert.equal(finished.state, 'finished');
    assert.equal(finished.claimId, null);
    assert.equal(finished.claimHolder, null);
    assert.equal(finished.claimExpiresAt, null);
    assert.equal(finished.rev, before.rev + 1);
    assert.ok(finished.result);
    passed++;
  });

  await t.test('16. release: clearClaimFields state=open, claim очищен (новая задача t3)', () => {
    total++;
    store.insertTask({
      id: 't3',
      title: 'Для релиза',
      body: '',
      kind: 'docs',
      area: 'agents',
      priority: 1,
      project: 'tfc-server',
      executor: null,
      state: 'open',
      rev: 1,
      author: 'Codex',
    });
    const claimed = store.claim(
      't3',
      { claimId: 'claim-rel', claimHolder: 'ocw-server', claimTtl: 600000 },
      Date.now(),
    );
    assert.equal(claimed.state, 'claimed');
    const released = store.clearClaimFields('t3', 'open', Date.now(), claimed.rev);
    assert.equal(released.state, 'open');
    assert.equal(released.claimId, null);
    assert.equal(released.claimHolder, null);
    assert.equal(released.rev, claimed.rev + 1);
    passed++;
  });

  await t.test('17. clearClaimFields со старым rev → HttpError 409', () => {
    total++;
    assert.throws(
      () => store.clearClaimFields('t3', 'open', Date.now(), 1),
      (err) => err instanceof HttpError && err.status === 409,
      'ожидался HttpError 409 при несовпадении ревизии',
    );
    passed++;
  });

  // ------------------------------------------------------------------ checklist
  await t.test('18. чек-лист: updateTask добавляет пункт, rev +1', () => {
    total++;
    const before = store.getTask('t1');
    const updated = store.updateTask(
      't1',
      {
        checklist: [...(before.checklist ?? []), { id: 'c1', text: 'Проверить конформ-тест', done: false }],
      },
      before.rev,
    );
    assert.equal(updated.rev, before.rev + 1);
    assert.equal(updated.checklist.length, 1);
    assert.equal(updated.checklist[0].text, 'Проверить конформ-тест');
    assert.equal(updated.checklist[0].done, false);
    passed++;
  });

  // ------------------------------------------------------------------ журнал (notes)
  await t.test('19. insertNote добавляет запись журнала (kind=system)', () => {
    total++;
    const note = store.insertNote('t1', { kind: 'system', author: 'ocw-server', text: 'тестовое системное событие' });
    assert.ok(note.id);
    assert.equal(note.task_id, 't1');
    assert.equal(note.kind, 'system');
    assert.equal(note.author, 'ocw-server');
    assert.equal(note.text, 'тестовое системное событие');
    assert.ok(note.createdAt);
    passed++;
  });

  await t.test('20. listNotes возвращает записи задачи в порядке создания', () => {
    total++;
    store.insertNote('t1', { kind: 'comment', author: 'Codex', text: 'комментарий после системного' });
    const notes = store.listNotes('t1');
    assert.ok(notes.length >= 2);
    const kinds = notes.map((n) => n.kind);
    assert.ok(kinds.includes('system') && kinds.includes('comment'));
    const systemIdx = notes.findIndex((n) => n.kind === 'system');
    const commentIdx = notes.findIndex((n) => n.kind === 'comment');
    assert.ok(commentIdx > systemIdx);
    passed++;
  });

  // ------------------------------------------------------------------ docs / artifacts
  await t.test('21. insertDoc создаёт запись документа, возвращает поля', () => {
    total++;
    const doc = store.insertDoc('t1', { title: 'План', type: 'plan', url: 'doc:986', author: 'Codex' });
    assert.equal(doc.task_id, 't1');
    assert.equal(doc.title, 'План');
    assert.equal(doc.type, 'plan');
    assert.equal(doc.url, 'doc:986');
    assert.equal(doc.author, 'Codex');
    assert.ok(doc.createdAt);
    passed++;
  });

  await t.test('22. insertArtifact создаёт запись артефакта, возвращает поля', () => {
    total++;
    const art = store.insertArtifact('t1', {
      file_id: 'f1',
      name: 'report.md',
      mime: 'text/markdown',
      sha256: 'abc123',
      size: 1024,
      author: 'Codex',
    });
    assert.equal(art.task_id, 't1');
    assert.equal(art.file_id, 'f1');
    assert.equal(art.name, 'report.md');
    assert.equal(art.mime, 'text/markdown');
    assert.equal(art.sha256, 'abc123');
    assert.equal(art.size, 1024);
    assert.equal(art.author, 'Codex');
    assert.ok(art.uploadedAt);
    passed++;
  });

  // ------------------------------------------------------------------ идемпотентность
  await t.test('23. idempotency: put/get и повторное получение кэшированного результата', () => {
    total++;
    const key = 'idem-' + randomBytes(16).toString('hex');
    const now = Date.now();
    store.idempotencyPut(key, {
      operation: 'create',
      task_id: 't1',
      result: { id: 't1', rev: 1 },
      createdAt: now,
      expiresAt: now + 86400000,
    });
    const cached = store.idempotencyGet(key);
    assert.ok(cached);
    assert.equal(cached.operation, 'create');
    assert.equal(cached.task_id, 't1');
    assert.deepEqual(cached.result, { id: 't1', rev: 1 });
    // повторное получение — тот же результат
    const cachedAgain = store.idempotencyGet(key);
    assert.deepEqual(cachedAgain, cached);
    passed++;
  });
});

// ------------------------------------------------------------------ итог
console.log(`\n${passed}/${total} проверок пройдено.`);
if (passed !== total) {
  console.error(`${total - passed} проверок не пройдено.`);
  process.exit(1);
} else {
  console.log('Все проверки профиля builtin/sqlite пройдены.');
  process.exit(0);
}
