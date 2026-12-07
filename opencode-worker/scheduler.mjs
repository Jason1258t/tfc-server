// Собственный планировщик воркера: разовые и повторяющиеся задания.
// Задания хранятся в <stateDir>/schedule.json (атомарная запись, 0600),
// выполняются циклом serve.mjs от имени пользователя воркера. Каждое задание
// перед запуском проходит проверку protected-paths (как и `ocw run`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './process.mjs';
import { checkCommand } from './protected-paths.mjs';

const STORE_VERSION = 1;
const MAX_JOBS = 200;
const MAX_OUTPUT = 8000;
const truncate = (s, n) => (typeof s === 'string' && s.length > n ? `…${s.slice(-n)}` : (s ?? ''));

export class Scheduler {
  constructor(config) {
    this.config = config;
    this.file = path.join(config.stateDir, 'schedule.json');
    this.running = false;
    this.jobs = this.load();
    // Задания, оставшиеся в 'running' после падения службы, считаем прерванными.
    let dirty = false;
    for (const job of this.jobs) {
      if (job.status === 'running') {
        job.status = 'failed';
        job.lastError = 'прервано перезапуском службы воркера';
        dirty = true;
      }
    }
    if (dirty) this.save();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw?.jobs)) return raw.jobs;
      return [];
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw new Error(`Не удалось прочитать ${this.file}: ${e.message}`);
    }
  }

  save() {
    const finished = this.jobs.filter((j) => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled');
    if (finished.length > MAX_JOBS) {
      const drop = new Set(finished.slice(0, finished.length - MAX_JOBS).map((j) => j.id));
      this.jobs = this.jobs.filter((j) => !drop.has(j.id));
    }
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: STORE_VERSION, jobs: this.jobs }, null, 2), {
      mode: 0o600,
    });
    fs.renameSync(tmp, this.file);
  }

  list() {
    return [...this.jobs].sort((a, b) => (a.runAt ?? 0) - (b.runAt ?? 0));
  }

  get(id) {
    return this.jobs.find((j) => j.id === id) ?? null;
  }

  /**
   * @param {{command: string, args?: string[], cwd?: string, at?: number|string, everyMs?: number|null, timeoutMs?: number}} input
   * `at` — время запуска (мс epoch или ISO-строка); по умолчанию «как можно скорее».
   * `everyMs` — интервал повторения (мин. 60 с); без него задание разовое.
   */
  add(input) {
    if (!input || typeof input.command !== 'string' || !input.command.trim())
      throw new Error('Нужна команда для запланированного задания');
    const args = input.args ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))
      throw new Error('Аргументы должны быть массивом строк');
    const cwd = input.cwd ?? this.config.stateDir;
    if (!path.isAbsolute(cwd)) throw new Error('cwd должен быть абсолютным путём');
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Каталог ${cwd} не существует`);
    const timeoutMs = input.timeoutMs ?? this.config.scheduleJobTimeoutMs ?? 1800000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 24 * 3600 * 1000)
      throw new Error('timeoutMs: от 1000 до 86400000 мс');
    const everyMs = input.everyMs ?? null;
    if (everyMs !== null && (!Number.isFinite(everyMs) || everyMs < 60000))
      throw new Error('Интервал повторения — не меньше 60 секунд');
    let runAt = Date.now();
    if (input.at !== undefined && input.at !== null) {
      const parsed = typeof input.at === 'number' ? input.at : Date.parse(String(input.at));
      if (!Number.isFinite(parsed)) throw new Error(`Неверная дата запуска: ${input.at}`);
      runAt = Math.max(Date.now(), parsed); // прошедшее время — выполнить как можно скорее
    }
    const verdict = checkCommand({ command: input.command, args, cwd });
    if (!verdict.ok) throw new Error(`Команда отклонена: ${verdict.error}`);
    const job = {
      id: `sch-${crypto.randomBytes(6).toString('hex')}`,
      command: input.command,
      args,
      cwd,
      createdAt: Date.now(),
      runAt,
      everyMs,
      timeoutMs,
      status: 'scheduled',
      runs: 0,
      lastRunAt: null,
      lastResult: null,
      lastError: null,
    };
    this.jobs.push(job);
    this.save();
    return job;
  }

  cancel(id) {
    const job = this.get(id);
    if (!job) return null;
    if (job.status === 'running') throw new Error('Задание уже выполняется; остановить его нельзя');
    if (job.status !== 'scheduled') return job; // идемпотентно
    job.status = 'cancelled';
    job.lastError = null;
    this.save();
    return job;
  }

  /** Выполнить все задания, срок которых наступил. Вызывается циклом serve.mjs. */
  async runDue() {
    if (this.running) return;
    this.running = true;
    try {
      const due = this.jobs.filter((j) => j.status === 'scheduled' && j.runAt <= Date.now());
      for (const job of due) await this.runJob(job);
    } finally {
      this.running = false;
    }
  }

  async runJob(job) {
    // Повторная проверка на момент запуска: файл заданий мог измениться с момента создания.
    const verdict = checkCommand({ command: job.command, args: job.args, cwd: job.cwd });
    job.status = 'running';
    job.lastRunAt = Date.now();
    job.runs += 1;
    this.save();
    if (!verdict.ok) {
      job.status = 'failed';
      job.lastError = `Команда отклонена при запуске: ${verdict.error}`;
      job.lastResult = null;
      this.afterRun(job);
      return;
    }
    try {
      const result = await run(job.command, job.args, {
        timeout: job.timeoutMs,
        cwd: job.cwd,
        allowFailure: true,
      });
      job.lastResult = {
        startedAt: job.lastRunAt,
        finishedAt: Date.now(),
        code: result.code,
        signal: result.signal ?? null,
        timedOut: result.timedOut === true,
        stdout: truncate(result.stdout, MAX_OUTPUT),
        stderr: truncate(result.stderr, 4000),
      };
      job.lastError = result.timedOut ? `Таймаут ${Math.round(job.timeoutMs / 1000)} с` : null;
      job.status = !result.timedOut && result.code === 0 ? 'done' : 'failed';
    } catch (e) {
      job.status = 'failed';
      job.lastError = e.message;
      job.lastResult = { startedAt: job.lastRunAt, finishedAt: Date.now(), code: null, error: e.message };
    }
    this.afterRun(job);
  }

  afterRun(job) {
    if (job.everyMs) {
      job.status = 'scheduled';
      job.runAt = Date.now() + job.everyMs;
    }
    this.save();
  }
}
