import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.mjs';
import { Executor, archiveAndRemove } from './executor.mjs';
import { classifyResources, readResources } from './resources.mjs';
import { retryDelay } from './retry.mjs';
import { run } from './process.mjs';
import { readEnvironment, saveModelChoice } from './config.mjs';
import { recoverAttempt } from './recovery.mjs';
import {
  applyProxyEnv,
  controlRequest,
  ensureOpencodeModel,
  fetchCatalog,
  provider,
  providerModel,
  readProviderKey,
  resolveModel,
} from './model.mjs';
import { taskText } from './tracker.mjs';
import { SessionChannel } from './session.mjs';

/** progress.json попытки (пишет runner.mjs) — в снимок идёт урезанным: он публикуется раз в несколько секунд */
function readProgress(dir) {
  const file = path.join(dir, 'progress.json');
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      ...p,
      lastText: typeof p.lastText === 'string' ? p.lastText.slice(-1000) : undefined,
      lastTools: Array.isArray(p.lastTools) ? p.lastTools.slice(-8) : undefined,
    };
  } catch {
    return null;
  }
}

export class Worker {
  constructor(config, executor = new Executor(config), sensor = () => readResources(config), tracker = null) {
    this.config = config;
    this.executor = executor;
    this.sensor = sensor;
    this.tracker = tracker;
    this.store = new Store(path.join(config.stateDir, 'queue.db'));
    this.sample = { mode: 'unknown' };
    this.error = null;
    this.stopping = false;
    this.mutating = Promise.resolve();
    this.normalSince = 0;
    this.criticalSince = 0;
    this.environmentCache = null;
    this.model = {
      checkedAt: 0,
      failed: false,
      catalogCount: 0,
      candidates: [],
      error: null,
      replaced: null,
    };
    this.snapshotFingerprint = null;
    this.snapshotPublishedAt = 0;
    /** Канал сессий для сайта (session.mjs) — держит соединение с сервером сборки, если трекер настроен */
    this.sessions = tracker
      ? new SessionChannel({
          tracker,
          store: this.store,
          unsubscribeMs: config.sessionUnsubscribeMs,
          readLog: (id, number) => this.logs(id, number),
        })
      : null;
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
      model: this.modelState(),
    };
  }
  modelState() {
    return {
      model: this.config.model,
      source: this.config.modelSource,
      checkedAt: this.model.checkedAt || null,
      catalogCount: this.model.catalogCount,
      candidates: this.model.candidates.slice(0, 12),
      error: this.model.error,
      replaced: this.model.replaced,
    };
  }
  /** Окружение worker из worker.env: прокси нужен и собственным запросам к каталогу NVIDIA. */
  environment() {
    if (this.environmentCache) return this.environmentCache;
    let env = {};
    try {
      env = readEnvironment(this.config.environmentFile);
    } catch {
      env = {};
    }
    applyProxyEnv(env);
    this.environmentCache = env;
    return env;
  }
  /**
   * Живой снимок для сайта (dev #491): текущая задача с прогрессом попытки, ждущие записи, недавние попытки,
   * ресурсы и пауза. Публикует publishSnapshot; сайт читает с сервера сборки, к воркеру напрямую не ходит.
   */
  async snapshot() {
    const tasks = this.store.list();
    const entry = (t) => ({ devId: t.devId, queueId: t.id, createdAt: t.createdAt, attempts: t.attempts.length });
    const running = tasks.find((t) => t.status === 'running');
    const attempt = running?.attempts.at(-1);
    return {
      host: os.hostname(),
      model: this.config.model || null,
      modelReady: (await this.providerReady()) || false,
      paused: this.store.paused(),
      error: this.error,
      resources: {
        mode: this.sample.mode,
        availableMiB: this.sample.availableMiB,
        swapFreeMiB: this.sample.swapFreeMiB,
        memoryPsi: this.sample.memoryPsi,
        minecraft: this.sample.minecraft,
        checkedAt: this.sample.checkedAt,
      },
      current:
        running && attempt
          ? {
              ...entry(running),
              status: running.status,
              startedAt: running.startedAt,
              attempt: {
                number: attempt.number,
                startedAt: attempt.startedAt,
                activeMs: Math.round(attempt.activeMs),
                branch: attempt.branch,
              },
              progress: readProgress(attempt.dir),
            }
          : null,
      waiting: tasks
        .filter((t) => ['pending', 'blocked'].includes(t.status))
        .map((t) => ({ ...entry(t), status: t.status, ...(t.status === 'blocked' && { reason: t.error ?? null }) })),
      history: tasks
        .flatMap((t) =>
          t.attempts
            .filter((a) => a.outcome)
            .map((a) => ({
              devId: t.devId,
              queueId: t.id,
              number: a.number,
              startedAt: a.startedAt,
              finishedAt: a.finishedAt ?? null,
              outcome: a.outcome,
              error: a.outcome === 'completed' ? null : (t.error ?? '').slice(0, 300) || null,
            })),
        )
        .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
        .slice(0, 30),
      updatedAt: Date.now(),
    };
  }
  /**
   * Публикация снимка: цикл serve.mjs зовёт раз в snapshotPollMs; при смене состояния уходит сразу,
   * без изменения — раз в snapshotHeartbeatMs, чтобы сайт видел, что воркер жив.
   */
  async publishSnapshot() {
    if (!this.tracker || this.stopping) return;
    const snapshot = await this.snapshot();
    // Отпечаток без updatedAt: меняется только состояние, а не момент публикации
    const fingerprint = JSON.stringify(snapshot, (key, value) => (key === 'updatedAt' ? undefined : value));
    const heartbeat = Date.now() - this.snapshotPublishedAt > this.config.snapshotHeartbeatMs;
    if (!heartbeat && fingerprint === this.snapshotFingerprint) return;
    try {
      await this.tracker.publish(snapshot);
      this.snapshotFingerprint = fingerprint;
      this.snapshotPublishedAt = Date.now();
    } catch (e) {
      console.error(`Публикация снимка воркера: ${e.message}`);
    }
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
  /** Задача дошла до агента OpenCode: по файлу, который runner пишет перед запуском модели */
  agentStarted(attempt, result = null) {
    if (result && result.agentStarted !== undefined) return result.agentStarted === true;
    const dir = attempt?.dir;
    return !!dir && fs.existsSync(path.join(dir, 'agent-started'));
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
      const updated = this.store.update(id, {
        status: 'cancelled',
        finishedAt: Date.now(),
        attempts: task.attempts,
        cleanupError: null,
        error: null,
      });
      this.trackOutcome(updated, this.agentStarted(attempt));
      if (attempt) this.sessions?.finished(id, attempt.number);
      return updated;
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
      if (this.tracker) {
        // Повтор возможен, только если задача снова в очереди трекера; чужую в работе он не отдаст
        try {
          await this.tracker.queue(task.devId, resume ? 'Повтор с продолжением сессии' : 'Повтор задачи');
        } catch (e) {
          throw Object.assign(new Error(`Трекер не вернул задачу в очередь: ${e.message}`), { statusCode: 409 });
        }
      }
      return this.store.update(id, {
        recovery,
        status: 'pending',
        error: null,
        cancelRequested: false,
        trackerOutcome: null,
        finishedAt: null,
        notBefore: 0,
        retryCount: 0,
      });
    });
  }
  /** Проект, в который попадают задачи, забранные из очереди трекера */
  pullProjectName() {
    const names = Object.keys(this.config.projects);
    const want = this.config.pullProject;
    if (want && this.config.projects[want]) return want;
    let workflow = this.config.workflowRepo;
    try {
      if (workflow) workflow = fs.realpathSync(workflow);
    } catch {
      /* workflowRepo может ещё не существовать */
    }
    return names.find((n) => this.config.projects[n].repo === workflow) ?? names[0];
  }
  /** Записать на задаче, что нужно сообщить трекеру: release (запуск не состоялся) или note (агент уже работал) */
  trackOutcome(task, started) {
    if (!this.tracker || task.status === 'completed') return;
    this.store.update(task.id, { trackerOutcome: started ? 'note' : 'release' });
  }
  /** Доставить в трекер отложенные итоги (release/note); ошибка — повторим на следующем такте */
  async flushTracker() {
    if (!this.tracker) return;
    for (const t of this.store.list().filter((x) => x.trackerOutcome === 'release' || x.trackerOutcome === 'note')) {
      const reason = t.error ?? 'причина не указана';
      const text =
        t.trackerOutcome === 'release'
          ? `Очередь воркера: запуск не состоялся — ${reason}`
          : `Очередь воркера: попытка ${t.attempts.length} остановлена — ${reason}`;
      try {
        await (t.trackerOutcome === 'release' ? this.tracker.release(t.devId, text) : this.tracker.note(t.devId, text));
        this.store.update(t.id, { trackerOutcome: 'done' });
      } catch (e) {
        this.error = `Отчёт трекеру (#${t.devId}): ${e.message}`;
        return;
      }
    }
  }
  /**
   * Сверка с очередью трекера: он — источник правды (задача в queued ждёт воркер).
   * Новые queued забираем, исчезнувшие из queued снимаем, пока по ним не началась работа агента.
   */
  syncTracker() {
    return this.serial(async () => {
      if (!this.tracker || this.stopping) return;
      let queued;
      try {
        queued = await this.tracker.queued();
      } catch (e) {
        this.error = `Очередь трекера недоступна: ${e.message}`;
        return;
      }
      this.error = null;
      const ids = new Set(queued.map((t) => t.id));
      for (const task of this.store
        .list()
        .filter((t) => ['pending', 'blocked'].includes(t.status) && !ids.has(t.devId))) {
        try {
          const cancelled = await this.cancelTask(task.id);
          this.store.update(task.id, { error: 'Снята из очереди: задачи нет в статусе queued' });
          this.trackOutcome(cancelled, this.agentStarted(task.attempts.at(-1)));
        } catch (e) {
          this.error = `Снятие ${task.id}: ${e.message}`;
          return;
        }
      }
      for (const t of queued) {
        const mine = this.store.list().filter((x) => x.devId === t.id);
        if (
          mine.some((x) => ['pending', 'blocked', 'running'].includes(x.status)) ||
          mine.some((x) => x.status === 'completed' || x.trackerOutcome === 'release' || x.trackerOutcome === 'note')
        )
          continue;
        try {
          const created = this.store.add(this.pullProjectName(), taskText(t, this.tracker.siteUrl));
          await this.tracker.note(t.id, `Забрано в очередь воркера: запись ${created.id.slice(0, 8)}`);
        } catch (e) {
          this.error = `Очередь трекера (#${t.id}): ${e.message}`;
          return;
        }
      }
    });
  }
  async providerReady() {
    if (Date.now() - (this.providerCheckedAt ?? 0) < 30000) return this.providerAvailable;
    this.providerCheckedAt = Date.now();
    try {
      const extra = this.environment();
      if (extra.NVIDIA_API_KEY) return (this.providerAvailable = true);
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
        (e) => e.id === provider && e.connections?.some((c) => c.type === 'credential'),
      );
    } catch {
      this.providerAvailable = false;
    }
    return this.providerAvailable;
  }
  /**
   * Модель NVIDIA по актуальному каталогу провайдера: настроенная модель сохраняется, отсутствующая
   * в каталоге заменяется доступной (auto) или требует решения владельца (manual). Каталог недоступен —
   * настройка не трогается.
   */
  async ensureModel({ force = false } = {}) {
    const now = Date.now();
    const wait = this.model.failed ? 60000 : this.config.modelCheckMs;
    if (!force && this.model.checkedAt && now - this.model.checkedAt < wait)
      return this.model.failed ? { ok: false, error: this.model.error } : { ok: true, model: this.config.model };
    const env = this.environment();
    const key = await readProviderKey({ opencode: this.config.opencode, home: this.config.agentHome, env });
    let catalog;
    try {
      catalog = await fetchCatalog({
        url: this.config.modelCatalogUrl,
        key,
        timeoutMs: this.config.modelCatalogTimeoutMs,
      });
    } catch (e) {
      // Каталог недоступен: работающую настройку не меняем, ошибку показываем в состоянии.
      const error = e.message;
      this.model = { ...this.model, checkedAt: now, failed: true, catalogCount: 0, error };
      if (this.config.model) return { ok: true, model: this.config.model, warning: error, unavailable: true };
      return { ok: false, error: `${error}. Укажите model в config.json — выбрать модель без каталога нельзя.` };
    }
    const decision = resolveModel({
      catalog,
      model: this.config.model,
      source: this.config.modelSource,
    });
    if (decision.action === 'keep') {
      this.model = {
        ...this.model,
        checkedAt: now,
        failed: false,
        catalogCount: catalog.length,
        candidates: decision.candidates,
        error: null,
      };
      ensureOpencodeModel(this.config, this.config.model);
      return { ok: true, model: this.config.model, changed: false };
    }
    if (decision.action === 'require') {
      const list = decision.candidates.slice(0, 5).join(', ');
      const error = `${decision.reason}. Доступные модели: ${list || 'нет'}. Укажите model в config.json.`;
      this.model = {
        ...this.model,
        checkedAt: now,
        failed: true,
        catalogCount: catalog.length,
        candidates: decision.candidates,
        error,
      };
      return { ok: false, error };
    }
    // Модель выбирается или заменяется: сначала контрольный запрос, молчаливая замена не годится.
    const failures = [];
    let chosen = '';
    for (const id of decision.candidates.slice(0, 3)) {
      const control = await controlRequest({
        url: this.config.modelChatUrl,
        key,
        model: id,
        timeoutMs: this.config.modelControlTimeoutMs,
      });
      if (control.ok) {
        chosen = id;
        break;
      }
      failures.push(`${id}: ${control.detail}`);
    }
    if (!chosen) {
      const error = `Ни одна доступная модель не ответила. ${failures.join('; ')}`;
      this.model = {
        ...this.model,
        checkedAt: now,
        failed: true,
        catalogCount: catalog.length,
        candidates: decision.candidates,
        error,
      };
      return { ok: false, error };
    }
    const previous = this.config.model;
    const model = providerModel(chosen);
    saveModelChoice(this.config, { model, source: this.config.modelSource });
    ensureOpencodeModel(this.config, model);
    this.model = {
      ...this.model,
      checkedAt: now,
      failed: false,
      catalogCount: catalog.length,
      candidates: decision.candidates,
      error: null,
      replaced: previous ? { from: previous, to: model, at: now, reason: decision.reason } : null,
    };
    console.log(`Модель worker: ${previous ? `${previous} → ` : ''}${model} (${decision.reason})`);
    return { ok: true, model, changed: true };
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
      else {
        const failed = this.store.update(task.id, { status: 'failed', error: e.message, finishedAt: Date.now() });
        this.trackOutcome(failed, false);
      }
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
        const failed = this.store.update(task.id, {
          status: 'failed',
          finishedAt: now,
          error: critical
            ? 'Задача остановлена для защиты памяти'
            : idle
              ? 'Нет вывода дольше разрешённого времени'
              : 'Превышено время выполнения',
        });
        this.trackOutcome(failed, this.agentStarted(attempt));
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
    const updated = this.store.update(task.id, {
      status: result.ok ? 'completed' : retry ? 'pending' : 'failed',
      recovery: retry ? (attempt.recovery ?? null) : null,
      result,
      attempts: task.attempts,
      error: result.error ?? null,
      finishedAt: retry ? null : Date.now(),
      retryCount: retry ? retries + 1 : retries,
      notBefore: retry ? Date.now() + delay : 0,
    });
    // Автоповтор остаётся в очереди; окончательный сбой уходит в трекер: агент работал — запись, нет — возврат в todo
    if (!result.ok && !retry) this.trackOutcome(updated, this.agentStarted(attempt, result));
    // Итоговый транскрипт — на сервер сборки (любой исход, включая отмену и kill: runner в них не успевает)
    this.sessions?.finished(task.id, attempt.number);
  }
  tick() {
    return this.serial(async () => {
      if (this.stopping) return;
      try {
        await this.flushTracker();
      } catch (e) {
        this.error = e.message;
      }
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
      else {
        const model = await this.ensureModel();
        if (!model.ok) reason = model.error;
      }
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
    this.sessions?.stop();
    await this.mutating;
    // Исполнение живёт в отдельных unit: остановка API не обрывает задачу.
    this.store.close();
  }
}
