#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const help = `Очередь OpenCode Worker
  ocw add --project tfc-plans --text 'Dev-задача #430 «…» — dev_get id=430 — URL'
  ocw add --project tfc-plans --file prompt.txt  (или --file - для stdin)
  ocw list | current | history | status | resources
  ocw show ID | logs ID [--attempt N] | cancel ID | retry ID [--resume]
  ocw model [--check] — модель NVIDIA и каталог провайдера; --check — обновить сейчас
  ocw pause | resume
  Общие флаги: --json, --url URL, --config PATH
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
    else if (['--project', '--text', '--file', '--attempt', '--url', '--config'].includes(arg)) {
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
  } else if (['show', 'logs', 'cancel', 'retry'].includes(command)) {
    if (!id) throw new Error('Нужен ID задачи очереди');
    route = '/tasks/' + encodeURIComponent(id) + (command === 'show' ? '' : '/' + command);
    if (flags.attempt) route += '?attempt=' + encodeURIComponent(flags.attempt);
    if (['cancel', 'retry'].includes(command)) method = 'POST';
    if (command === 'retry') data = { resume: !!flags.resume };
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
  else if (command === 'logs') process.stdout.write(result.text);
  else if (Array.isArray(result)) {
    if (!result.length) console.log('Задач нет.');
    for (const t of result)
      console.log(`${t.id}  ${t.status}  ${t.project}  #${t.devId}  попыток ${t.attempts.length}`);
  } else console.log(JSON.stringify(result, null, 2));
}
main().catch((e) => {
  console.error(`Ошибка: ${e.message}`);
  process.exitCode = 1;
});
