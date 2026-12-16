#!/usr/bin/env node
/**
 * CLI OCW сервера — ключи и TaskService задачи прямо на сервере, без HTTP.
 * Standalone-сервис рядом с воркером: не зависит от запущенного HTTP-сервера,
 * pack server, TFC или Supabase. Взаимодействует напрямую с task-store + auth.
 *
 *   DATA_DIR=<папка> node cli.mjs key add <имя> [--role admin|worker|site]
 *   DATA_DIR=<папка> node cli.mjs key list | key revoke <id>
 *
 *   DATA_DIR=<папка> node cli.mjs task create --key <ключ> --title <строка>
 *       [--body ...] [--kind feature|fix|refactor|docs|infra|idea]
 *       [--area ...] [--priority 0-3] [--project ...] [--executor ...]
 *       [--state open|queued] [--idempotency-key ...]
 *   DATA_DIR=<папка> node cli.mjs task queue --key <ключ> --id <id задачи>
 *   DATA_DIR=<папка> node cli.mjs task watch [--key <ключ>] [--id ...]
 *       [--project ...] [--state ...] [--limit N]
 *   DATA_DIR=<папка> node cli.mjs task backup [--dir <папка>]
 *   DATA_DIR=<папка> node cli.mjs task restore <файл.bak>
 *   DATA_DIR=<папка> node cli.mjs task stats
 *
 * Ключ OCW: --key или переменная окружения OCW_KEY.
 * Для create/queue нужна роль admin/worker. Для watch — ключ любой роли.
 * stats/backup/restore — локальные файловые операции (владелец DATA_DIR), без ключа.
 */

import { openAuth } from './lib/auth.mjs';
import { openTaskStore } from './lib/task-store.mjs';
import { openTaskStoreSupabase } from './lib/task-store-supabase.mjs';
import { openTaskStoreTfc } from './lib/task-store-tfc.mjs';
import { validateAdapterStorage, TASK_ADAPTER_TFC } from './lib/config.mjs';
import { HttpError } from './lib/util.mjs';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const dataDir = process.env.OCW_DATA_DIR ?? process.env.DATA_DIR ?? './data';
const dbPath = path.join(dataDir, 'dev.db');
const tasksAdapter = (process.env.OCW_TASKS_ADAPTER ?? 'builtin').toLowerCase();
const tasksStorage = process.env.OCW_TASKS_STORAGE ?? 'sqlite';
const [cmd, sub, ...rest] = process.argv.slice(2);

// Валидация adapter/storage при инициализации CLI (не скрытый фоллбэк).
validateAdapterStorage({ tasksAdapter, tasksStorage });

const KINDS = new Set(['feature', 'fix', 'refactor', 'docs', 'infra', 'idea']);
const STATES = new Set(['open', 'queued']);

/** Разбор argv на флаги --name значение и позиционные аргументы. */
function parseFlags(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function genId() {
  return randomBytes(16).toString('hex');
}

function normalizePriority(v) {
  if (v === undefined || v === null) return 1;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 3) throw new HttpError(400, 'priority должен быть целым 0–3');
  return n;
}

/** Кто пришёл по ключу (--key или OCW_KEY) или null. auth.check ждёт "Bearer <ключ>". */
async function whoByKey(flags) {
  const key = flags.key ?? process.env.OCW_KEY;
  if (!key) return null;
  const auth = openAuth(dataDir);
  return auth.check(`Bearer ${key}`);
}

function requireWrite(who) {
  if (!who) throw new HttpError(401, 'Нужен ключ OCW: --key или переменная OCW_KEY');
  if (who.role !== 'admin' && who.role !== 'worker')
    throw new HttpError(403, 'Нужен ключ администратора или исполнителя OCW (admin/worker)');
  return who;
}

function requireRead(who) {
  if (!who) throw new HttpError(401, 'Нужен ключ OCW: --key или переменная OCW_KEY');
  return who;
}

function padRight(s, len) {
  s = String(s ?? '');
  return s.length > len ? s.slice(0, len - 1) + '…' : s + ' '.repeat(len - s.length);
}

/** Табличный вывод списка задач. */
function printTable(tasks) {
  const cols = [
    { key: 'id', len: 16 },
    { key: 'state', len: 10 },
    { key: 'rev', len: 4 },
    { key: 'title', len: 30 },
    { key: 'project', len: 16 },
    { key: 'executor', len: 16 },
    { key: 'updatedAt', len: 16 },
  ];
  const head = cols.map((c) => padRight(c.key, c.len)).join(' ');
  const sep = cols.map((c) => '-'.repeat(c.len)).join(' ');
  console.log(head);
  console.log(sep);
  for (const t of tasks) {
    console.log(cols.map((c) => padRight(t[c.key], c.len)).join(' '));
  }
  if (tasks.length === 0) console.log('(нет задач)');
}

async function main() {
  // ---------------------------------------------------------------- key
  if (cmd === 'key') {
    const auth = openAuth(dataDir);
    if (sub === 'add') {
      const { flags, positionals } = parseFlags(rest);
      const role = flags.role ?? 'site';
      const k = await auth.add(positionals.join(' '), role, 'cli');
      console.log(
        `Ключ OCW «${k.name}» (${k.role}), id ${k.id}. Сохраните его — больше он нигде не показывается:\n${k.key}`,
      );
    } else if (sub === 'list') {
      for (const k of await auth.list())
        console.log(`${k.id}  ${k.role.padEnd(6)}  ${k.name}  (${k.createdAt}, выдал ${k.createdBy})`);
    } else if (sub === 'revoke') {
      const { positionals } = parseFlags(rest);
      const k = await auth.revoke(positionals[0]);
      console.log(`Отозван ключ OCW «${k.name}» (${k.role})`);
    } else {
      console.log(
        'DATA_DIR=<папка> node cli.mjs key add <имя> [--role admin|worker|site] | key list | key revoke <id>',
      );
      process.exit(0);
    }
    return;
  }

  // ---------------------------------------------------------------- task
  if (cmd === 'task') {
    const { flags, positionals } = parseFlags(rest);
    let store;
    if (tasksAdapter === TASK_ADAPTER_TFC) {
      if (!process.env.OCW_PACK_BASE || !process.env.OCW_PACK_TOKEN) {
        throw new Error('adapter=tfc требует OCW_PACK_BASE и OCW_PACK_TOKEN');
      }
      store = openTaskStoreTfc({
        packBase: process.env.OCW_PACK_BASE,
        packToken: process.env.OCW_PACK_TOKEN,
        workspace: 'pack',
        project: 'pack',
      });
    } else if (tasksStorage === 'supabase') {
      if (!process.env.OCW_TASKS_SUPABASE_URL || !process.env.OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY) {
        throw new Error(
          'OCW_TASKS_STORAGE=supabase требует OCW_TASKS_SUPABASE_URL и OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY',
        );
      }
      store = openTaskStoreSupabase({
        supabaseUrl: process.env.OCW_TASKS_SUPABASE_URL,
        serviceRoleKey: process.env.OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY,
      });
    } else {
      store = openTaskStore(dataDir);
    }
    try {
      if (sub === 'create') {
        const who = requireWrite(await whoByKey(flags));
        const title = flags.title;
        if (!title) throw new HttpError(400, 'Нужен --title задачи');
        const kind = flags.kind ?? 'feature';
        if (!KINDS.has(kind)) throw new HttpError(400, `kind — ${[...KINDS].join(' или ')}`);
        const priority = normalizePriority(flags.priority);
        const state = flags.state ?? 'open';
        if (!STATES.has(state)) throw new HttpError(400, `state — ${[...STATES].join(' или ')}`);
        const id = genId();
        const now = Date.now();
        let created;
        if (flags['idempotency-key']) {
          const existing = store.idempotencyGet(flags['idempotency-key']);
          if (existing) {
            const t = store.getTask(existing.task_id);
            if (t && t.title === title && t.author === who.name) {
              console.log(JSON.stringify({ id: t.id, rev: t.rev, state: t.state, idempotency: 'cached' }));
              return;
            }
            throw new HttpError(409, 'IDEMPOTENCY_REPLAY: тот же ключ с другими параметрами задачи');
          }
        }
        created = await store.tx(() => {
          const t = store.insertTask({
            id,
            title,
            body: String(flags.body ?? ''),
            kind,
            area: flags.area ?? null,
            priority,
            project: flags.project ?? null,
            executor: flags.executor ?? null,
            state,
            queuedAt: state === 'queued' ? now : null,
            rev: 1,
            author: who.name,
            dependsOn: [],
            checklist: [],
            docs: [],
            artifacts: [],
          });
          store.insertNote(id, {
            kind: 'system',
            author: who.name,
            text: `создана задача «${title}» (idempotencyKey=${flags['idempotency-key'] ?? '-'})`,
          });
          return t;
        });
        if (flags['idempotency-key']) {
          try {
            store.idempotencyPut(flags['idempotency-key'], {
              operation: 'create',
              task_id: id,
              result: { id, rev: created.rev },
              createdAt: now,
              expiresAt: now + 24 * 60 * 60 * 1000,
            });
          } catch {}
        }
        console.log(JSON.stringify({ id: created.id, rev: created.rev, state: created.state }));
      } else if (sub === 'queue') {
        requireWrite(await whoByKey(flags));
        const id = flags.id;
        if (!id) throw new HttpError(400, 'Нужен --id задачи');
        const current = store.getTask(id);
        if (!current) throw new HttpError(404, 'Задача не найдена');
        const now = Date.now();
        const updated = store.updateTask(id, { state: 'queued', queuedAt: now }, current.rev, now);
        console.log(
          JSON.stringify({ id: updated.id, rev: updated.rev, state: updated.state, queuedAt: updated.queuedAt }),
        );
      } else if (sub === 'watch') {
        requireRead(await whoByKey(flags));
        const limit = flags.limit !== undefined ? Number(flags.limit) : undefined;
        let tasks = await store.listTasks({
          project: flags.project ?? undefined,
          state: flags.state ?? undefined,
          limit,
        });
        if (flags.id) tasks = tasks.filter((t) => t.id === flags.id);
        printTable(tasks);
      } else if (sub === 'backup') {
        const dir = flags.dir;
        const res = store.backup(dir);
        console.log(JSON.stringify({ ok: true, file: res.file, size: res.size, at: res.at }));
      } else if (sub === 'restore') {
        const file = positionals[0];
        if (!file) throw new HttpError(400, 'Нужен путь к файлу бэкапа: task restore <файл.bak>');
        if (!fs.existsSync(file)) throw new HttpError(404, 'Файл бэкапа не найден: ' + file);
        console.warn('ВНИМАНИЕ: перед restore сервер OCW должен быть остановлен.');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.chmodSync(dataDir, 0o700);
        fs.copyFileSync(file, dbPath);
        fs.chmodSync(dbPath, 0o600);
        console.log(JSON.stringify({ ok: true, restored: dbPath }));
      } else if (sub === 'stats') {
        console.log(JSON.stringify(store.stats()));
      } else {
        console.log(
          'task create --key <ключ> --title <строка> [--body ...] [--kind ...] [--area ...] [--priority 0-3] [--project ...] [--executor ...] [--state open|queued] [--idempotency-key ...] |\n' +
            'task queue --key <ключ> --id <id> |\n' +
            'task watch [--key <ключ>] [--id ...] [--project ...] [--state ...] [--limit N] |\n' +
            'task backup [--dir <папка>] |\n' +
            'task restore <файл.bak> |\n' +
            'task stats',
        );
        process.exit(0);
      }
    } finally {
      store.close();
    }
    return;
  }

  console.log(
    'DATA_DIR=<папка> node cli.mjs key add <имя> [--role admin|worker|site] | key list | key revoke <id> |\n' +
      '  task create | task queue | task watch | task backup | task restore <файл.bak> | task stats',
  );
  process.exit(cmd ? 1 : 0);
}

main().catch((e) => {
  console.error(e instanceof HttpError ? e.message : (e && e.message) || String(e));
  process.exit(1);
});
