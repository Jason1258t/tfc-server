#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { update } from './update.mjs';

const help = `Очередь OpenCode Worker
  ocw add --project tfc-plans --text 'Dev-задача #430 «…» — dev_get id=430 — URL'
  ocw add --project tfc-plans --file prompt.txt  (или --file - для stdin)
  ocw list | current | history | status | resources
  ocw show ID | logs ID [--attempt N] [--offset B] [--limit B] [--filter TEXT] [--stream S] | cancel ID | retry ID [--resume] [--force]
  ocw diagnose ID — все попытки, последний полезный шаг, активная команда, длительность, артефакты, состояние dev-задачи
  ocw diff ID [--attempt N] — изменения попытки и связанные worktree
  ocw export ID [--attempt N] [--out FILE] [--include-archive] — архив артефактов попытки
  ocw restore ID [--attempt N] — восстановить worktree отменённой попытки из её архива
  ocw model [--check] — модель NVIDIA и каталог провайдера; --check — обновить сейчас
  ocw admin update --revision SHA [--timeout N] — обновить worker и дождаться готовности API
  ocw pause | resume
  Общие флаги: --json, --url URL, --config PATH
  Потоки журнала: output (журнал агента), journal (стадии), tools (вызовы инструментов), system (журнал systemd).
  Ключ: OCW_TOKEN или token в ~/.config/ocw/client.json.
  Адрес: OCW_URL или url в клиентском файле (по умолчанию http://127.0.0.1:8790).
  pause запрещает новые запуски; текущая задача продолжает работу.`;

async function main() {
  const positional = [];
  const flags = {};
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (['--help', '-h'].includes(arg)) {
      console.log(help);
      return;
    }
    if (arg === '--json') flags.json = true;
    else if (arg === '--resume') flags.resume = true;
    else if (arg === '--check') flags.check = true;
    else if (arg === '--force') flags.force = true;
    else if (arg === '--include-archive') flags.includeArchive = true;
    else if (
      [
        '--project',
        '--text',
        '--file',
        '--attempt',
        '--url',
        '--config',
        '--offset',
        '--limit',
        '--filter',
        '--stream',
        '--out',
        '--revision',
        '--timeout',
      ].includes(arg)
    ) {
      if (process.argv[i + 1] === undefined) throw new Error(`Нет значения ${arg}`);
      flags[arg.slice(2)] = process.argv[++i];
    } else if (arg.startsWith('-')) throw new Error(`Неизвестный флаг ${arg}`);
    else positional.push(arg);
  }
  const [command, id] = positional;
  if (!command) {
    console.log(help);
    return;
  }
  if (command === 'admin') {
    if (id !== 'update') throw new Error('Подкоманда admin: update');
    const revision = flags.revision;
    if (!revision) throw new Error('Нужна ревизия: --revision <40-значный SHA>');
    if (!/^[0-9a-f]{40}$/i.test(revision)) {
      throw new Error('Неверная ревизия: ожидается полный 40-значный SHA (0-9a-f)');
    }
    const timeout = flags.timeout === undefined ? 60 : Number(flags.timeout);
    if (!Number.isInteger(timeout) || timeout <= 0) {
      throw new Error('Неверный timeout: ожидается положительное целое число секунд');
    }
    const result = await update({ revision, timeout });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) {
      console.log(`Обновление завершено: ревизия ${result.revision}, API готов, ревизия подтверждена`);
    } else console.error(`Ошибка обновления: ${result.error ?? 'неизвестная ошибка'}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  let client = {};
  const file = flags.config ?? process.env.OCW_CLIENT_CONFIG ?? path.join(os.homedir(), '.config/ocw/client.json');
  if (fs.existsSync(file)) client = JSON.parse(fs.readFileSync(file, 'utf8'));
  const base = flags.url ?? process.env.OCW_URL ?? client.url ?? 'http://127.0.0.1:8790';
  const address = new URL(base);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password)
    throw new Error('Неверный URL');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname);
  if (address.protocol === 'http:' && !local && !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address.hostname))
    throw new Error('HTTP без TLS разрешён только через loopback или Tailscale');
  const token = process.env.OCW_TOKEN ?? client.token;
  if (!token) throw new Error('Нужен OCW_TOKEN или клиентский файл с token');
  let route,
    method = 'GET',
    data;
  if (command === 'add') {
    let text = flags.text;
    if (flags.file) text = fs.readFileSync(flags.file === '-' ? 0 : flags.file, 'utf8');
    data = { project: flags.project ?? client.project, text };
    route = '/tasks';
    method = 'POST';
  } else if (command === 'list') route = '/tasks?status=pending,blocked,running';
  else if (command === 'current') route = '/tasks?status=running';
  else if (command === 'history') route = '/tasks?status=completed,failed,cancelled';
  else if (['status', 'resources', 'pause', 'resume'].includes(command)) {
    route = '/' + command;
    if (['pause', 'resume'].includes(command)) method = 'POST';
  } else if (command === 'model') {
    route = flags.check ? '/model/check' : '/model';
    if (flags.check) method = 'POST';
  } else if (['show', 'logs', 'cancel', 'retry', 'diagnose', 'diff', 'export', 'restore'].includes(command)) {
    if (!id) throw new Error('Нужен ID задачи очереди');
    route = '/tasks/' + encodeURIComponent(id) + (command === 'show' ? '' : '/' + command);
    const query = new URLSearchParams();
    if (flags.attempt) query.set('attempt', flags.attempt);
    if (command === 'logs') {
      if (flags.offset) query.set('offset', flags.offset);
      if (flags.limit) query.set('limit', flags.limit);
      if (flags.filter) query.set('filter', flags.filter);
      if (flags.stream) query.set('stream', flags.stream);
    }
    if (query.size) route += '?' + query.toString();
    if (['cancel', 'retry', 'export', 'restore'].includes(command)) method = 'POST';
    if (command === 'retry') data = { resume: !!flags.resume, force: !!flags.force };
    if (command === 'export')
      data = {
        attempt: flags.attempt ? Number(flags.attempt) : undefined,
        out: flags.out,
        includeArchive: !!flags.includeArchive,
      };
    if (command === 'restore') data = { attempt: flags.attempt ? Number(flags.attempt) : undefined };
  } else throw new Error(`Неизвестная команда ${command}`);
  const response = await fetch(new URL(route, base), {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else if (command === 'logs') process.stdout.write(result.text ?? '');
  else if (Array.isArray(result)) {
    if (!result.length) console.log('Задач нет.');
    for (const t of result)
      console.log(`${t.id}  ${t.status}  ${t.project}  #${t.devId}  попыток ${t.attempts.length}`);
  } else if (command === 'diagnose') console.log(diagnoseText(result));
  else console.log(JSON.stringify(result, null, 2));
}

/** Человеческий вид диагностики: попытки, причины, полезный шаг, артефакты, состояние dev-задачи. */
function diagnoseText(data) {
  const lines = [];
  const task = data.task ?? {};
  lines.push(`Задача очереди ${task.id} — dev #${task.devId}, проект ${task.project}, статус ${task.status}`);
  if (task.error) lines.push(`Ошибка: ${task.error}`);
  if (task.result)
    lines.push(
      `Итог: попытка ${task.result.attempt}, ${task.result.outcome}${task.result.reason ? ` (${task.result.reason})` : ''}`,
    );
  if (data.dev) {
    lines.push(
      `Dev-задача: статус ${data.dev.status ?? '—'}, исполнитель ${data.dev.assignee ?? '—'}, ветка ${data.dev.branch ?? '—'}${
        data.dev.url ? ` — ${data.dev.url}` : ''
      }`,
    );
    if (data.dev.error) lines.push(`Dev-задача недоступна: ${data.dev.error}`);
  }
  lines.push(`Попыток: ${data.attempts?.length ?? 0}`);
  for (const attempt of data.attempts ?? []) {
    const duration = attempt.durationMs ? `${Math.round(attempt.durationMs / 1000)} с` : 'не завершена';
    lines.push(
      `— попытка ${attempt.number}: ${attempt.outcome ?? 'выполняется'}${attempt.reason ? ` (${attempt.reason})` : ''}, ${duration}, unit ${attempt.unit}, ветка ${attempt.branch}`,
    );
    if (attempt.error) lines.push(`    ошибка: ${attempt.error}`);
    if (attempt.network?.endpoint || attempt.network?.status)
      lines.push(
        `    сеть: ${attempt.network.operation ?? '—'}${attempt.network.endpoint ? ` ${attempt.network.endpoint}` : ''}${
          attempt.network.status ? ` HTTP ${attempt.network.status}` : ''
        }${attempt.network.cause?.code ? ` ${attempt.network.cause.code}` : ''}`,
      );
    const useful = attempt.lastUsefulStep;
    if (useful) lines.push(`    последний полезный шаг: ${useful.stage}/${useful.event} — ${useful.detail ?? ''}`);
    if (attempt.lastTool)
      lines.push(
        `    последний инструмент: ${attempt.lastTool.name}${attempt.lastTool.title ? ` — ${attempt.lastTool.title}` : ''}`,
      );
    lines.push(
      `    артефакты: ${(attempt.artifacts ?? []).map((a) => `${a.name} (${a.bytes} Б)`).join(', ') || 'нет'}`,
    );
  }
  if (data.current?.command)
    lines.push(`Активная команда: pid ${data.current.command.pid} — ${data.current.command.command}`);
  if (data.loop?.detected) lines.push(`Зацикливание: ${data.loop.reason}`);
  if (data.worktrees?.length) {
    lines.push('Worktree:');
    for (const w of data.worktrees) lines.push(`— ${w.project}: ${w.path} (${w.branch ?? '—'})`);
  }
  return lines.join('\n');
}
main().catch((e) => {
  console.error(`Ошибка: ${e.message}`);
  process.exitCode = 1;
});
