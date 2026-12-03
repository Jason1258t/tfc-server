import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.mjs';
import { Executor, archiveAndRemove } from './executor.mjs';
import { classifyResources, readResources } from './resources.mjs';
import { retryDelay } from './retry.mjs';
import { run } from './process.mjs';
import { readEnvironment } from './config.mjs';
import { recoverAttempt } from './recovery.mjs';

export class Worker {
  constructor(config, executor = new Executor(config), sensor = () => readResources(config)) {
    this.config = config;
    this.executor = executor;
    this.sensor = sensor;
    this.store = new Store(path.join(config.stateDir, 'queue.db'));
    this.sample = { mode: 'unknown' };
    this.error = null;
    this.stopping = false;
    this.mutating = Promise.resolve();
    this.normalSince = 0;
    this.criticalSince = 0;
  }
  serial(operation) {
    const result = this.mutating.then(operation);
    this.mutating = result.catch(() => {});
    return result;
  }
  resources() {
    return this.sample;
  }
  status() {
    const tasks = this.store.list();
    return {
      paused: this.store.paused(),
      resources: this.sample,
      error: this.error,
      running: tasks.find((t) => t.status === 'running') ?? null,
      waiting: tasks.filter((t) => ['pending', 'blocked'].includes(t.status)).length,
      stopping: this.stopping,
    };
  }
  logs(id, number) {
    const task = this.store.get(id);
    const index = number === null || number === undefined ? task.attempts.length - 1 : Number(number) - 1;
    const attempt = task.attempts[index];
    if (!attempt) return '';
    const file = path.join(attempt.dir, 'output.log');
    if (!fs.existsSync(file)) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const bytes = Math.min(size, 262144);
      const buf = Buffer.alloc(bytes);
      fs.readSync(fd, buf, 0, bytes, size - bytes);
      return (size > bytes ? '… последние 256 КиБ …\n' : '') + buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }
  cancel(id) {
    return this.serial(() => this.cancelTask(id));
  }
  async cancelTask(id) {
    let task = this.store.get(id);
    if (task.status === 'cancelled' && !task.cleanupError) return task;
    if (task.status === 'completed') throw new Error('Выполненная задача уже завершена; отмена не откатывает выпуск');
    task = this.store.update(id, { cancelRequested: true });
    const attempt = task.attempts.at(-1);
    let stopped = !attempt;
    try {
      if (attempt) {
        const state = await this.executor.inspect(attempt.unit);
        if (state.LoadState !== 'not-found') await this.executor.stop(attempt.unit);
        stopped = true;
        const cleanup = await archiveAndRemove(this.config.projects[task.project], attempt);
        task.attempts[task.attempts.length - 1] = { ...attempt, cleanup, finishedAt: Date.now(), outcome: 'cancelled' };
      }
      return this.store.update(id, {
        status: 'cancelled',
        finishedAt: Date.now(),
        attempts: task.attempts,
        cleanupError: null,
        error: null,
      });
    } catch (e) {
      this.store.update(id, {
        status: stopped ? 'failed' : 'running',
        error: 'Отмена не завершена',
        cleanupError: e.message,
      });
      throw e;
    }
  }
  retry(id, { resume = false } = {}) {
    return this.serial(async () => {
      const task = this.store.get(id);
      if (!['failed', 'cancelled'].includes(task.status) || task.cleanupError)
        throw new Error('Повтор доступен после завершённой ошибки или отмены');
      const recovery = resume
        ? await recoverAttempt(this.config.projects[task.project], task.attempts.at(-1), this.config)
        : null;
      return this.store.update(id, {
        recovery,
        status: 'pending',
        error: null,
        cancelRequested: false,
        finishedAt: null,
        notBefore: 0,
        retryCount: 0,
      });
    });
  }
  async providerReady() {
    if (!this.config.model) return false;
    if (Date.now() - (this.providerCheckedAt ?? 0) < 30000) return this.providerAvailable;
    this.providerCheckedAt = Date.now();
    try {
      const extra = readEnvironment(this.config.environmentFile);
      if (this.config.model.startsWith('nvidia/') && extra.NVIDIA_API_KEY) return (this.providerAvailable = true);
      const { stdout } = await run(this.config.opencode, ['auth', 'list', '--standalone', '--format', 'json'], {
        cwd: this.config.agentHome,
        timeout: 20000,
        env: {
          ...process.env,
          HOME: this.config.agentHome,
          XDG_CONFIG_HOME: path.join(this.config.agentHome, '.config'),
          XDG_DATA_HOME: path.join(this.config.agentHome, '.local/share'),
        },
      });
      const entries = JSON.parse(stdout);
      this.providerAvailable = entries.some(
        (e) => e.id === this.config.model.split('/')[0] && e.connections?.some((c) => c.type === 'credential'),
      );
    } catch {
      this.providerAvailable = false;
    }
    return this.providerAvailable;
  }
  async launch(task) {
    const project = this.config.projects[task.project];
    const n = task.attempts.length + 1;
    const short = task.id.replaceAll('-', '');
    const unit = `ocw-${short}-${n}.service`;
    const dir = path.join(this.config.stateDir, 'runs', task.id, String(n));
    const attempt = {
      number: n,
      unit,
      dir,
      worktree: task.recovery?.worktree ?? path.join(project.repo, '.claude/worktrees', `ocw-${short}-${n}`),
      branch: task.recovery?.branch ?? `feat/ocw-${task.devId}-${short.slice(0, 8)}-${n}`,
      ...(task.recovery ? { recovery: task.recovery } : {}),
      startedAt: Date.now(),
      activeMs: 0,
      resourceMode: null,
    };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    task = this.store.update(task.id, {
      status: 'running',
      recovery: null,
      startedAt: Date.now(),
      error: null,
      attempts: [...task.attempts, attempt],
      notBefore: 0,
    });
    const config = { ...this.config, token: undefined, projects: undefined };
    fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify({ task, attempt, project, config }), { mode: 0o600 });
    try {
      await this.executor.start(task, attempt, project);
    } catch (e) {
      // Неудачный ответ systemd-run не доказывает, что unit не запустился.
      const state = await this.executor.inspect(unit);
      if (['active', 'activating', 'deactivating'].includes(state.ActiveState)) this.error = e.message;
      else this.store.update(task.id, { status: 'failed', error: e.message, finishedAt: Date.now() });
    }
  }
  async reconcile(task) {
    const attempt = task.attempts.at(-1);
    if (!attempt) throw new Error('Running без попытки');
    const state = await this.executor.inspect(attempt.unit);
    if (['active', 'activating', 'deactivating'].includes(state.ActiveState)) {
      const mode = this.sample.mode;
      const now = Date.now();
      attempt.activeMs +=
        attempt.resourceMode === 'critical' ? 0 : Math.min(now - (attempt.lastTick ?? now), this.config.pollMs * 2);
      attempt.lastTick = now;
      if (mode !== attempt.resourceMode) {
        await this.executor.mode(attempt.unit, mode);
        attempt.resourceMode = mode;
      }
      const log = path.join(attempt.dir, 'heartbeat');
      const lastOutput = fs.existsSync(log) ? fs.statSync(log).mtimeMs : attempt.startedAt;
      const idle = mode !== 'critical' && now - lastOutput > this.config.idleTimeoutMs;
      const exhausted = attempt.activeMs > this.config.timeoutMs;
      const critical = mode === 'critical' && now - this.criticalSince > this.config.criticalGraceMs;
      if (idle || exhausted || critical) {
        await this.executor.stop(attempt.unit);
        this.store.update(task.id, {
          status: 'failed',
          finishedAt: now,
          error: critical
            ? 'Задача остановлена для защиты памяти'
            : idle
              ? 'Нет вывода дольше разрешённого времени'
              : 'Превышено время выполнения',
        });
      } else this.store.update(task.id, { attempts: task.attempts });
      return;
    }
    const file = path.join(attempt.dir, 'result.json');
    let result;
    try {
      result = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      result = {
        ok: false,
        error: 'Попытка прервана без результата (перезапуск/OOM/ошибка запуска)',
        retryable: false,
      };
    }
    attempt.finishedAt = result.finishedAt ?? Date.now();
    attempt.outcome = result.ok ? 'completed' : 'failed';
    const retries = task.retryCount ?? 0;
    const retry = !result.ok && result.retryable && retries + 1 < this.config.maxAttempts;
    const delay = retryDelay(this.config, retries, result.retryAfterMs ?? 0);
    this.store.update(task.id, {
      status: result.ok ? 'completed' : retry ? 'pending' : 'failed',
      recovery: retry ? (attempt.recovery ?? null) : null,
      result,
      attempts: task.attempts,
      error: result.error ?? null,
      finishedAt: retry ? null : Date.now(),
      retryCount: retry ? retries + 1 : retries,
      notBefore: retry ? Date.now() + delay : 0,
    });
  }
  tick() {
    return this.serial(async () => {
      if (this.stopping) return;
      try {
        const snapshot = this.sensor();
        const mode = classifyResources(snapshot, this.config, this.sample.mode);
        this.sample = { ...snapshot, mode };
        this.error = null;
        if (mode === 'normal') this.normalSince ||= Date.now();
        else this.normalSince = 0;
        if (mode === 'critical') this.criticalSince ||= Date.now();
        else this.criticalSince = 0;
      } catch (e) {
        this.sample = { ...this.sample, mode: 'critical', error: e.message };
        this.error = e.message;
        this.normalSince = 0;
        this.criticalSince ||= Date.now();
      }
      const tasks = this.store.list();
      for (const task of tasks.filter(
        (t) => t.cancelRequested && t.status !== 'cancelled' && (t.status === 'running' || !t.cleanupError),
      )) {
        try {
          await this.cancelTask(task.id);
        } catch (e) {
          this.error = e.message;
          return;
        }
      }
      for (const task of this.store.list().filter((t) => t.status === 'running')) await this.reconcile(task);
      if (this.store.list().some((t) => t.status === 'running') || this.store.paused()) return;
      const next = this.store.next();
      if (!next) return;
      let reason = null;
      if (this.sample.mode !== 'normal' || Date.now() - this.normalSince < this.config.settleMs)
        reason = 'Ожидание свободных ресурсов';
      else if (!(await this.providerReady())) reason = 'Нужно настроить модель и ключ провайдера OpenCode';
      if (reason) {
        if (next.status !== 'blocked' || next.error !== reason)
          this.store.update(next.id, { status: 'blocked', error: reason });
        return;
      }
      await this.launch(next);
    });
  }
  async shutdown() {
    this.stopping = true;
    await this.mutating;
    // Исполнение живёт в отдельных unit: остановка API не обрывает задачу.
    this.store.close();
  }
}
