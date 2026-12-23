import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './util.mjs';
import { planGeneratedRetention } from './generated-retention.mjs';
import {
  BUILD_ID,
  digest,
  json,
  durableJson,
  syncDir,
  inspectGeneratedTree,
  verifyEnvelope,
} from './generated-evidence.mjs';

const exists = async (p) => {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};
const envelope = (body) => ({ ...body, sha256: digest(body) });

export async function openGeneratedStorage({
  dataDir,
  gate,
  references,
  enabled = false,
  acceptance,
  fault = async () => {},
}) {
  const root = path.join(dataDir, 'data');
  const control = path.join(dataDir, 'generated-retention');
  const privateDir = async (dir) => {
    await fs.mkdir(dir, { mode: 0o700, recursive: true });
    // Durable имя каталога необходимо до перемещения output внутрь.
    await syncDir(path.dirname(dir));
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.mode & 0o077 || st.uid !== process.getuid?.())
      throw Error('Карантин должен быть приватным каталогом владельца процесса');
    if (st.dev !== (await fs.lstat(root)).dev) throw Error('Карантин должен быть на той же FS');
  };
  async function namespace() {
    for (const dir of [dataDir, root]) {
      const st = await fs.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Недопустимый корень generated storage');
    }
  }
  async function policy() {
    const file = path.join(dataDir, 'generated-retention-policy.json');
    if (!(await exists(file))) return { pinned: [], inputs: [], configured: false };
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.mode & 0o022 || st.uid !== process.getuid?.())
      throw Error('Небезопасный policy file');
    const p = await json(file);
    if (
      p.version !== 1 ||
      !Array.isArray(p.pinned) ||
      !Array.isArray(p.inputs) ||
      [...p.pinned, ...p.inputs].some((id) => !BUILD_ID.test(id))
    )
      throw Error('Некорректная политика');
    return { ...p, configured: true };
  }
  async function context() {
    const refs = references();
    const p = await policy();
    const jobsDir = path.join(dataDir, 'jobs');
    const disk = await fs.readdir(jobsDir);
    // spec остаётся после аварии; процесс-сирота может всё ещё писать generated outputs.
    const unknownJobs = disk
      .filter((n) => /^j.*\.json$/.test(n) && !/\.(result|spec|generated)\.json$/.test(n))
      .some((n) => !refs.jobs.some((j) => n === `${j.id}.json`));
    const uncertain =
      unknownJobs ||
      disk.some((n) => n.endsWith('.spec.json')) ||
      refs.accepting > 0 ||
      refs.jobs.some((j) => !['done', 'failed'].includes(j.state));
    return { refs, p, uncertain, digest: digest({ refs, p, uncertain }) };
  }
  async function evidence(id, ctx, dir = path.join(root, id)) {
    if (!BUILD_ID.test(id)) throw Error('Некорректный ID');
    const source = await json(path.join(dataDir, 'snapshots', `${id}.json`));
    if (source.id !== id) throw Error('Нет исходного снимка владельца');
    const build = await json(path.join(dir, '.build.json'));
    const job = ctx.refs.jobs.find((j) => j.id === build.job);
    if (
      !job ||
      job.kind !== 'build' ||
      job.snapshot !== id ||
      job.state !== 'done' ||
      !job.finishedAt ||
      digest(job.result?.build) !== digest(build)
    )
      throw Error('Нет точного terminal receipt');
    const later = ctx.refs.jobs.some(
      (j) =>
        j.snapshot === id && j.kind === 'build' && j.id !== job.id && (!j.createdAt || j.createdAt >= job.createdAt),
    );
    if (later) throw Error('Есть более поздняя попытка сборки');
    const terminal = await json(path.join(dataDir, 'jobs', `${job.id}.json`));
    const result = await json(path.join(dataDir, 'jobs', `${job.id}.result.json`));
    if (
      digest(terminal) !== digest(job) ||
      digest(result) !== digest(job.result) ||
      result.kind !== 'build' ||
      result.snapshot !== id
    )
      throw Error('Terminal job/result расходится с состоянием сервера');
    const raw = await json(path.join(dataDir, 'jobs', `${job.id}.generated.json`));
    const receipt = verifyEnvelope(raw);
    if (
      receipt.version !== 1 ||
      receipt.owner !== 'pack-generated' ||
      receipt.snapshot !== id ||
      receipt.job !== job.id
    )
      throw Error('Неверный владелец receipt');
    const tree = await inspectGeneratedTree(dir, (await fs.lstat(root)).dev);
    if (digest(tree) !== digest(receipt.tree)) throw Error('Generated файлы не совпадают с terminal manifest');
    const index = await json(path.join(dir, '.index.json'));
    if (index.snapshot !== id || !Array.isArray(index.files)) throw Error('Неверный historical index');
    const names = new Set();
    for (const f of index.files) {
      if (names.has(f.path)) throw Error('Повтор в historical index');
      names.add(f.path);
      const actual = tree.files.find((entry) => entry.path === f.path);
      if (!actual || actual.sha256 !== f.sha256 || actual.size !== f.size)
        throw Error('Historical index не совпадает с файлами');
    }
    return {
      id,
      verifiedTerminal: true,
      completedAt: job.finishedAt,
      verifiedManifest: true,
      exclusiveOwnership: true,
      allocatedBytes: tree.allocatedBytes,
      manifestSha256: digest(tree),
      tree,
      job: job.id,
    };
  }
  async function inventory() {
    await namespace();
    const ctx = await context();
    const builds = [];
    for (const id of (await fs.readdir(root)).sort()) {
      if (!BUILD_ID.test(id)) continue;
      try {
        builds.push(await evidence(id, ctx));
      } catch (e) {
        builds.push({ id, hold: e.message });
      }
    }
    const plan = planGeneratedRetention({
      builds,
      current: ctx.refs.current,
      history: ctx.refs.history,
      pinned: ctx.p.pinned,
      inputs: [
        ...ctx.p.inputs,
        ...ctx.refs.jobs.filter((j) => ['queued', 'running'].includes(j.state)).map((j) => j.snapshot),
      ],
      referencesComplete: !ctx.uncertain,
    });
    const operations = [];
    if (await exists(control)) {
      await privateDir(control);
      for (const operation of (await fs.readdir(control)).sort()) {
        try {
          const { body } = await load(operation);
          operations.push({
            operation,
            id: body.id,
            state: body.state,
            receiptSha256: digest(body),
            bytesReclaimed: body.bytesReclaimed,
          });
        } catch (e) {
          operations.push({ operation, state: 'unknown', hold: e.message });
        }
      }
    }
    for (const entry of plan.entries) {
      if (operations.some((op) => op.id === entry.id && !['restored', 'purged'].includes(op.state))) {
        entry.action = 'hold';
        entry.reasons.push('unfinished-quarantine-operation');
      }
    }
    plan.candidateAllocatedBytes = plan.entries
      .filter((e) => e.action === 'candidate')
      .reduce((n, e) => n + e.allocatedBytes, 0);
    const unknownOperations = operations.some((op) => op.state === 'unknown');
    const disk = await fs.statfs(root);
    const body = {
      ...plan,
      sha256: undefined,
      applyAllowed: enabled && ctx.p.configured && !ctx.uncertain && !unknownOperations,
      blockedBy: !enabled
        ? 'Политика выключена'
        : !ctx.p.configured
          ? 'Нет owner policy file'
          : ctx.uncertain
            ? 'Неизвестные/открытые задания'
            : unknownOperations
              ? 'Неизвестные операции карантина'
              : null,
      metrics: {
        heldBuilds: plan.entries.filter((e) => e.action === 'hold').length,
        candidates: plan.entries.filter((e) => e.action === 'candidate').length,
        bytesReclaimed: operations.reduce((n, op) => n + (op.state === 'purged' ? op.bytesReclaimed : 0), 0),
      },
      contextSha256: ctx.digest,
      operations,
      ignoredNamespaceEntries: (await fs.readdir(root)).filter((id) => !BUILD_ID.test(id)),
      holds: builds.filter((b) => b.hold).map(({ id, hold }) => ({ id, reason: hold })),
      disk: { freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize },
    };
    delete body.sha256;
    // Изменение свободного места не меняет согласуемый план удаления.
    const { disk: _disk, ...stable } = body;
    return { ...body, sha256: digest(stable) };
  }
  async function load(operation) {
    if (!/^[0-9a-f-]{36}$/.test(operation)) throw new HttpError(400, 'Неверный ID операции');
    await privateDir(control);
    const dir = path.join(control, operation);
    if (!(await exists(dir))) throw new HttpError(404, 'Нет такой операции');
    await privateDir(dir);
    const receiptFile = path.join(dir, 'receipt.json');
    const st = await fs.lstat(receiptFile);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.mode & 0o077 || st.uid !== process.getuid?.())
      throw Error('Небезопасный receipt');
    const body = verifyEnvelope(await json(path.join(dir, 'receipt.json')));
    if (!['prepared', 'quarantined', 'restoring', 'restored', 'purging', 'purged'].includes(body.state))
      throw Error('Неизвестное состояние операции');
    if (digest(body.tree) !== body.manifestSha256 || body.allocatedBytes !== body.tree.allocatedBytes)
      throw Error('Несогласованный manifest операции');
    if (
      body.operation !== operation ||
      body.version !== 1 ||
      body.owner !== 'pack-generated' ||
      !BUILD_ID.test(body.id)
    )
      throw Error('Неверный receipt операции');
    return { dir, body };
  }
  const save = async (dir, body) => durableJson(path.join(dir, 'receipt.json'), envelope(body));
  function requireEnabled() {
    if (!enabled) throw new HttpError(403, 'Retention выключен; доступен только dry-run');
  }
  async function safeContext(id) {
    const ctx = await context();
    if (ctx.uncertain || !ctx.p.configured) throw new HttpError(409, 'Неполные сведения о ссылках');
    // Неизвестный receipt может скрывать другую незавершённую операцию того же ID.
    if (await exists(control)) {
      await privateDir(control);
      for (const operation of await fs.readdir(control)) {
        try {
          await load(operation);
        } catch {
          throw new HttpError(409, 'Неизвестные операции карантина');
        }
      }
    }
    const protectedIds = [
      ctx.refs.current,
      ctx.refs.history?.findLast((h) => h.id !== ctx.refs.current)?.id,
      ...ctx.p.pinned,
      ...ctx.p.inputs,
    ];
    if (protectedIds.includes(id)) throw new HttpError(409, 'Сборка стала защищённой');
    return ctx;
  }
  async function reconcile(dir, body) {
    const source = path.join(root, body.id);
    const target = path.join(dir, 'output');
    const a = await exists(source),
      b = await exists(target);
    if (a && b) throw new HttpError(409, 'Оба пути существуют; требуется разбор владельцем');
    if (body.state === 'purged') {
      if (b) throw Error('После purge появился неизвестный output');
      return body;
    }
    if (body.state === 'restored') {
      if (!a || b) throw Error('Неоднозначное восстановление');
      return body;
    }
    if (body.state === 'purging') return body;
    if (!a && !b) throw Error('Оба пути отсутствуют; восстановление запрещено');
    const tree = await inspectGeneratedTree(a ? source : target, (await fs.lstat(root)).dev);
    if (digest(tree) !== body.manifestSha256) throw Error('Содержимое карантина изменилось');
    const state = a ? 'restored' : 'quarantined';
    body = { ...body, state };
    await save(dir, body);
    return body;
  }
  return {
    plan: () => gate.exclusive(inventory),
    async quarantine({ planSha256, id }) {
      requireEnabled();
      return gate.exclusive(async () => {
        const plan = await inventory();
        if (
          !plan.applyAllowed ||
          plan.sha256 !== planSha256 ||
          !plan.entries.some((e) => e.id === id && e.action === 'candidate')
        )
          throw new HttpError(409, 'План устарел или сборка защищена');
        const ctx = await safeContext(id);
        const item = await evidence(id, ctx);
        await privateDir(control);
        const operation = randomUUID();
        const dir = path.join(control, operation);
        await privateDir(dir);
        let body = {
          version: 1,
          owner: 'pack-generated',
          operation,
          id,
          state: 'prepared',
          planSha256,
          manifestSha256: item.manifestSha256,
          tree: item.tree,
          job: item.job,
          allocatedBytes: item.allocatedBytes,
          bytesReclaimed: 0,
          createdAt: new Date().toISOString(),
        };
        await save(dir, body);
        await fault('prepared');
        // Повторная проверка непосредственно перед rename; никакая новая заявка не может войти в gate.
        if ((await context()).digest !== ctx.digest || (await evidence(id, ctx)).manifestSha256 !== item.manifestSha256)
          throw Error('Ссылки или output изменились');
        await fs.rename(path.join(root, id), path.join(dir, 'output'));
        await syncDir(root);
        await syncDir(dir);
        await fault('renamed');
        body = { ...body, state: 'quarantined' };
        await save(dir, body);
        return envelope(body);
      });
    },
    async recover({ operation, restore = false }) {
      requireEnabled();
      return gate.exclusive(async () => {
        await namespace();
        let { dir, body } = await load(operation);
        body = await reconcile(dir, body);
        if (!restore || body.state === 'restored' || body.state === 'purged') return envelope(body);
        if (body.state !== 'quarantined') throw new HttpError(409, 'Частичный purge нельзя восстановить');
        const ctx = await context();
        if (ctx.uncertain) throw new HttpError(409, 'Есть неизвестные/открытые задания');
        const source = path.join(root, body.id);
        if (await exists(source)) throw new HttpError(409, 'Восстановление не перезаписывает сборку');
        await evidence(body.id, ctx, path.join(dir, 'output'));
        body = { ...body, state: 'restoring' };
        await save(dir, body);
        await fault('restoring');
        await fs.rename(path.join(dir, 'output'), source);
        await syncDir(root);
        await syncDir(dir);
        await fault('restored');
        body = { ...body, state: 'restored' };
        await save(dir, body);
        return envelope(body);
      });
    },
    async purge({ operation, receiptSha256, confirm }) {
      requireEnabled();
      if (confirm !== 'PURGE_GENERATED_OUTPUT') throw new HttpError(400, 'Требуется отдельное подтверждение purge');
      return gate.exclusive(async () => {
        await namespace();
        let { dir, body } = await load(operation);
        if (receiptSha256 !== digest(body)) throw new HttpError(409, 'Receipt изменился');
        body = await reconcile(dir, body);
        if (body.state === 'purged') return envelope(body);
        if (!['quarantined', 'purging'].includes(body.state)) throw new HttpError(409, 'Нет карантина для purge');
        const purgeContext = await safeContext(body.id);
        if (await exists(path.join(root, body.id))) throw new HttpError(409, 'Generated ID снова существует');
        const output = path.join(dir, 'output');
        const remaining = (await exists(output))
          ? await inspectGeneratedTree(output, (await fs.lstat(root)).dev)
          : null;
        if (body.state !== 'purging' && (!remaining || digest(remaining) !== body.manifestSha256))
          throw Error('Карантин не совпадает с манифестом');
        if (remaining) {
          for (const f of remaining.files)
            if (!body.tree.files.some((old) => digest(old) === digest(f)))
              throw Error('Неизвестный или изменённый файл при resume purge');
          for (const d of remaining.directories)
            if (!body.tree.directories.some((old) => digest(old) === digest(d)))
              throw Error('Неизвестный каталог при resume purge');
        }
        if (typeof acceptance !== 'function') throw new HttpError(409, 'Не настроена реальная проверка API/health');
        const accepted = await acceptance(references());
        if (accepted?.ok !== true) throw new HttpError(409, 'Проверка current/rollback API и health не пройдена');
        if ((await safeContext(body.id)).digest !== purgeContext.digest)
          throw new HttpError(409, 'Ссылки изменились при проверке API');
        const finalRemaining = (await exists(output))
          ? await inspectGeneratedTree(output, (await fs.lstat(root)).dev)
          : null;
        if (digest(finalRemaining) !== digest(remaining))
          throw new HttpError(409, 'Карантин изменился во время проверки API');
        const freeBefore = await fs.statfs(root);
        body = { ...body, state: 'purging', acceptance: accepted };
        await save(dir, body);
        await fault('purging');
        // После durable intent допустим только resume purge по подмножеству исходного manifest.
        await fs.rm(output, { recursive: true, force: true });
        await syncDir(dir);
        await fault('purged');
        const freeAfter = await fs.statfs(root);
        body = {
          ...body,
          state: 'purged',
          bytesReclaimed: body.allocatedBytes,
          allocatedBytesRemoved: body.allocatedBytes,
          filesystemFreeDeltaBytes: freeAfter.bavail * freeAfter.bsize - freeBefore.bavail * freeBefore.bsize,
          purgedAt: new Date().toISOString(),
        };
        await save(dir, body);
        return envelope(body);
      });
    },
  };
}
