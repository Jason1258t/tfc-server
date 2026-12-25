#!/usr/bin/env node
/**
 * Сервер сборки «TFC Studio»: хранит сборку (моды, конфиги, KubeJS, ресурспаки, данные мира) снимками и раздаёт
 * её программе tfc. План — docs/plans/pack-cli.md. Без зависимостей, Node 22+. Настройки — переменные окружения
 * (см. .env.example), установка — README.md. Вход — ключ: Authorization: Bearer <ключ>.
 *
 *   GET    /health                  — жив ли (без ключа)
 *   GET    /pack/current            — текущий снимок                         player
 *   GET    /pack/snapshots          — история (сводки) и текущий             player
 *   GET    /pack/snapshots/:id      — снимок целиком                         player
 *   GET    /blobs/:sha256           — файл (Range — докачка)                 player
 *   POST   /blobs/pack              — { sha256: [...] } → мелкие файлы одним gzip-потоком  player
 *   POST   /blobs/missing           — { sha256: [...] } → { missing }        admin
 *   PUT    /blobs/:sha256           — залить файл, тело — содержимое         admin
 *   POST   /pack/snapshots          — создать снимок                         admin
 *   POST   /pack/current            — { id } или { rollback: true }          admin
 *   GET    /auth/me                 — имя, id и роль текущего ключа         player
 *   POST   /site/login              — вход сайта ключом: { idToken } анонимного входа → отметка player (CORS)  player
 *   POST   /site/logout             — снять отметку: Authorization — ID-токен сайта (CORS)
 *   GET    /admin/keys              — ключи (без самих ключей)               admin
 *   POST   /admin/keys              — { name, role } → { key, ... }          admin
 *   DELETE /admin/keys/:id          — отозвать ключ                          admin
 *   POST   /admin/rebuild           — собрать данные сайта (+ git pull, части)  admin
 *   POST   /admin/publish           — опубликовать собранное (по умолчанию пробно) admin
 *   GET    /jobs, GET /jobs/:id     — задания сборки: состояние и лог           admin
 *   GET    /data                    — собранные данные текущего снимка: список   player
 *   GET    /data/:snapshot/<путь>   — файл собранных данных                     player
 *   GET    /site/datapacks?name=…   — датапаки сайта «Ставить в мир» (+ названные)  player
 *   GET    /site/kubejs?name=…      — скрипты KubeJS «Ставить на сервер» (+ названные) player
 *   GET    /site/schematics         — схемы библиотеки (без превью)              player
 *   GET    /site/files/:id          — исходник схемы (.nbt из хранилища сайта)   player
 *   GET    /site/addons?v=2         — аддоны: карточка + версии с jar (Firestore addonVersions); v=2 — и manual,  player
 *                                     beta=1 — и беты (2.7.0-beta.3): старые программы приняли бы их за последние
 *   POST   /site/reports            — отчёт tfc report (лог, краш, zip пачки): тело — байты, X-Report — JSON
 *                                     { name, kind, type, label, note, files, taskId } → lib/reports.mjs  player
 *                                     (admin — ещё id, createdAt, author, sha256: перенос из Firestore)
 *   GET    /reports?kind=           — отчёты, свежие сверху (CORS)       ключ любой роли или вход сайта
 *   GET|DELETE /reports/:id, GET /reports/:id/content — отчёт, удалить, содержимое (как скачивание)
 *   GET    /neoforge/:version       — толстый установщик NeoForge: { file, sha256, size }  player
 *   POST   /admin/neoforge          — { version, file, sha256 }: установщик (блоб уже залит)  admin
 *   POST   /admin/addons            — { addon, version, file, sha256, size }: jar версии (блоб уже залит)
 *                                     → запись в addonVersions (новая — черновик)          admin
 *   GET    /admin/changes           — правки конфигов от агента (Firestore configChanges) admin
 *   POST   /admin/changes/:id       — { status: applied|rejected, results, updateTime } admin
 *   GET    /print-checks            — проверка печати схем (dev #305): очередь и итоги (CORS)  player/вход сайта
 *   POST   /print-checks/claim      — исполнитель берёт пачку { worker, max }   worker
 *   POST   /print-checks/progress   — { batch, stage, note }                     worker
 *   POST   /print-checks/result     — { batch, result } или { batch, error, log } worker
 *   POST   /print-checks/recheck    — { ids } или { all: true }                  admin
 *   /dev/…                           — задачи разработки (SQLite, lib/dev.mjs): ключ любой роли или вход сайта
 *     GET|POST /dev/tasks, GET|PATCH|DELETE /dev/tasks/:id, POST /dev/tasks/:id/notes,
 *     POST /dev/tasks/:id/checks | start | finish (без baseRev),
 *     GET /dev/tasks?order=queue — порядок очереди воркера (queued_at), POST /dev/queue {ids} — пересортировать,
 *     PUT /dev/worker — снимок состояния воркера (публикует сам воркер ключом admin/worker),
 *     GET /dev/worker — снимок для сайта (null, воркер ещё не публиковал),
 *     POST /dev/worker/pause — поставить воркера на паузу (прокси к API воркера: WORKER_CONTROL_HOST:WORKER_CONTROL_PORT, по умолчанию 127.0.0.1:8790; ключ WORKER_CONTROL_TOKEN, admin/worker-ключ),
 *     POST /dev/worker/resume — снять с паузы (то же; ответ — worker.status() воркера),
 *     сообщения сессии воркера (lib/dev-session.mjs) — канал по запросу:
 *     GET /dev/worker/stream — SSE воркеру: кто смотрит задачу, запросы «отдай лог» (ключ admin/worker),
 *     POST /dev/worker/session — от воркера: пачки транскрипта {devId, attempt, reset, events}, итог попытки
 *     {final, devId, number, queueId, outcome, events}, ответ на запрос {id, text|error},
 *     GET /dev/session?task= — SSE сайту: живой транскрипт попытки (кольцо последних событий), ответы,
 *     POST /dev/session/log {task} — журнал попытки спрашивает у воркера; GET /dev/sessions/:id[/:попытка] — итоги,
 *     GET|POST /dev/docs, GET|PATCH|DELETE /dev/docs/:id, GET /dev/meta, POST /dev/import (admin),
 *     журнал и документы (lib/dev-log.mjs): GET /dev/tasks/:id/notes, GET /dev/find, GET /dev/docs/:id/read,
 *     POST /dev/docs/:id/edit, POST /dev/docs/:id/append,
 *     GET /dev/open?ref=, POST|DELETE /dev/links,
 *     вложения (lib/dev-files.mjs): GET|POST /dev/tasks/:id/files, GET|DELETE /dev/files/:id, GET /dev/files/:id/content
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { generatedGate } from './lib/generated-gate.mjs';
import { openGeneratedStorage } from './lib/generated-storage.mjs';
import { lockGeneratedRuntime } from './lib/generated-runtime.mjs';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  PROVISIONER_HEADER,
  readProvisionerPolicy,
  openEngineeringProvisioner,
} from './lib/engineering-provisioner.mjs';
import { fileURLToPath } from 'node:url';
import { queueHeader, queuePolicy, queueCapabilities } from './lib/panel-queue.mjs';
import { legacyOcw } from './lib/legacy-ocw.mjs';
import { openDev } from './lib/dev.mjs';
import { ADMISSION_HEADER, openAdmissionHttp } from './lib/admission-http.mjs';
import { openScopedReconciliation, SCOPED_HEADER } from './lib/scoped-reconciliation.mjs';
import { isExecutorControlAdmin, isExecutorControlNamespace, parseExecutorControl } from './lib/dev-worker.mjs';
import { verifyAppCheck, verifyIdTokenClaims } from './lib/firebase-auth.mjs';
import { authorizeAttachmentRequest, isAttachmentWrite } from './lib/attachment-write-policy.mjs';
import {
  isQueueExecutorNamespace,
  parseQueueExecutorPath,
  parseQueueExecutorBody,
  relayQueueExecutor,
} from './lib/queue-executor.mjs';
import { scriptsRuntime } from './lib/scripts-runtime.mjs';
import { openJobs, PUBLISH } from './lib/jobs.mjs';
import { deploymentsOf } from './lib/datapacks.mjs';
import { changeDatapacks, snapshotDatapacks } from './lib/datapack-deployment.mjs';
import { openKeys } from './lib/keys.mjs';
import {
  DAILY_REPORT_AUTH_HEADER,
  isDailyReportCredential,
  isDailyReportWrite,
  openDailyReportKeys,
} from './lib/daily-report-keys.mjs';
import { openSite } from './lib/site.mjs';
import { openSiteLogins } from './lib/site-login.mjs';
import { openStore } from './lib/store.mjs';
import { openNeoforge } from './lib/neoforge.mjs';
import { openPrintChecks } from './lib/print-checks.mjs';
import { openReports } from './lib/reports.mjs';
import { openMedia } from './lib/media.mjs';
import { openUpdates } from './lib/updates.mjs';
import { HttpError, SHA256_RE } from './lib/util.mjs';
import { openAuthorityHttp, AUTHORITY_HEADER } from './lib/authority-http.mjs';
import { loadPairedProfile, loadPairedPeer, pairedRuntime } from './lib/paired-profile.mjs';
import { pairedBodyLimit } from './lib/engineering-scope.mjs';
import { openPairedHttp, PAIRED_HEADER } from './lib/paired-http.mjs';
import { proxyDev } from './lib/ocw-proxy.mjs';

const env = process.env;
const dynamicPolicy =
  env.ENGINEERING_PROVISIONER_POLICY_FILE === undefined
    ? null
    : readProvisionerPolicy(env.ENGINEERING_PROVISIONER_POLICY_FILE);
if (
  dynamicPolicy &&
  (env.TASK_PAIRED_PROFILE_FILE !== undefined ||
    env.TASK_PAIRED_PEER_FILE !== undefined ||
    env.TASK_AUTHORITY_HTTP_FILE !== undefined ||
    env.TASK_AUTHORITY_PEER_HTTP_FILE !== undefined ||
    env.TASK_ADMISSION_HTTP_FILE !== undefined ||
    env.TASK_ADMISSION_KEY_ID !== undefined ||
    env.DEV_RECONCILIATION_SCOPE_FILE !== undefined ||
    env.OCW_PROXY_BASE ||
    env.PACK_OCW_ROLLBACK_KEY_ID !== undefined ||
    (env.PACK_OCW_LEGACY_MODE !== undefined && env.PACK_OCW_LEGACY_MODE !== 'closed'))
)
  throw Error('Dynamic engineering requires isolated closed legacy mode');
const legacy = legacyOcw(
  env.TASK_PAIRED_PROFILE_FILE === undefined && !dynamicPolicy ? env : { PACK_OCW_LEGACY_MODE: 'closed' },
);
const queueAccess = queuePolicy(env);
const config = {
  port: Number(env.PORT ?? 8788),
  host: env.HOST ?? '127.0.0.1',
  dataDir: path.resolve(env.DATA_DIR ?? './data'),
  maxBlobSize: Number(env.MAX_BLOB_SIZE ?? 1024 ** 3),
  maxTotalBytes: Number(env.MAX_TOTAL_BYTES ?? 50 * 1024 ** 3),
  minFreeBytes: Number(env.MIN_FREE_BYTES ?? 1024 ** 3),
  maxJsonBody: 32 * 1024 ** 2,
  /** Временный compatibility proxy: /dev/* перенасляются на OCW сервер (см. lib/ocw-proxy.mjs). */
  ocwProxyBase: legacy ? '' : (env.OCW_PROXY_BASE ?? ''),
};

// Явный полный профиль проверяется вместе с bridge до открытия любых БД.
const pairedProfile = loadPairedProfile(env);
const peer = loadPairedPeer(env, pairedProfile);
if (pairedProfile) {
  const existing = openKeys(config.dataDir),
    roles = pairedProfile.raw.roles;
  const ids = (await existing.list()).map((k) => k.id);
  for (const name of ['admission', 'controller', 'operator'])
    if (
      ids.includes(roles[name].id) ||
      (await existing.hasHash(roles[name].tokenSha256)) ||
      roles[name].tokenSha256 === env.PACK_PANEL_QUEUE_TOKEN_SHA256
    )
      throw Error('Роли профиля должны иметь отдельные ключи');
  const readAuthority = openAuthorityHttp(env.TASK_AUTHORITY_HTTP_FILE);
  if (!readAuthority) throw Error('Для парного профиля нужен канал канонических квитанций');
  if (
    readAuthority &&
    (Object.values(roles).some((r) => r.id === readAuthority.principal.id) ||
      ['admission', 'controller', 'operator'].some((name) => roles[name].tokenSha256 === readAuthority.tokenSha256))
  )
    throw Error('Чтение квитанций должно иметь отдельный ключ');
}
const pairedHttp = openPairedHttp(pairedProfile);
const peerHttp = openPairedHttp(peer);
lockGeneratedRuntime(config.dataDir);
const generated = generatedGate();
const store = await openStore(config.dataDir, config);
const neoforge = openNeoforge(config.dataDir, store);
const keys = openKeys(config.dataDir);
const dailyReportKeys = openDailyReportKeys(config.dataDir);
if (queueAccess && (await keys.hasHash(env.PACK_PANEL_QUEUE_TOKEN_SHA256))) throw Error('Нужен отдельный ключ очереди');
const authorityHttp = openAuthorityHttp(env.TASK_AUTHORITY_HTTP_FILE);
const peerAuthorityHttp = openAuthorityHttp(env.TASK_AUTHORITY_PEER_HTTP_FILE);
const engineeringPeer = peer?.request.profileId === 'bounded-engineering-v1';
if (engineeringPeer) {
  if (
    !peerAuthorityHttp ||
    !authorityHttp ||
    authorityHttp.project !== pairedProfile.request.project ||
    peerAuthorityHttp.project !== peer.request.project ||
    peerAuthorityHttp.principal.id !== authorityHttp.principal.id ||
    peerAuthorityHttp.tokenSha256 !== authorityHttp.tokenSha256
  )
    throw Error('Нужны адресные файлы чтения для обоих проектов engineering');
} else if (peerAuthorityHttp) throw Error('Дополнительный reader допускается только для engineering');
const admissionHttp =
  pairedProfile?.admission ?? openAdmissionHttp(env.TASK_ADMISSION_HTTP_FILE, env.TASK_ADMISSION_KEY_ID);
if (
  admissionHttp &&
  ((await keys.list()).some((k) => k.id === admissionHttp.principal.id) ||
    (await keys.hasHash(admissionHttp.tokenSha256)))
)
  throw Error('Ключ допуска не должен быть общим ключом Pack');
if (
  authorityHttp &&
  ((await keys.list()).some((k) => k.id === authorityHttp.principal.id) ||
    (await keys.hasHash(authorityHttp.tokenSha256)) ||
    authorityHttp.tokenSha256 === admissionHttp?.tokenSha256 ||
    authorityHttp.tokenSha256 === env.PACK_PANEL_QUEUE_TOKEN_SHA256)
)
  throw Error('Ключ чтения квитанций должен быть отдельным');
if (authorityHttp && config.ocwProxyBase)
  throw Error('Каноническая квитанция требует локальный TaskService без прокси');
if (env.DEV_RECONCILIATION_SCOPE_FILE && config.ocwProxyBase)
  throw new Error('Scoped reconciliation requires the canonical Pack task and snapshot store');
const scopedReconciliation = openScopedReconciliation(env.DEV_RECONCILIATION_SCOPE_FILE, config.dataDir);
if (dynamicPolicy) {
  const principals = [dynamicPolicy.provisioner, dynamicPolicy.authority, ...Object.values(dynamicPolicy.roles)];
  const ids = (await keys.list()).map((k) => k.id);
  for (const p of principals)
    if (
      ids.includes(p.id) ||
      (p.tokenSha256 && ((await keys.hasHash(p.tokenSha256)) || p.tokenSha256 === env.PACK_PANEL_QUEUE_TOKEN_SHA256))
    )
      throw Error('Dynamic roles require separate credentials');
}
let registry, registryDb;
const dynamicDevs = new Map();
const openProfile = (profile, dynamicRow) =>
  openDev(config.dataDir, {
    protectedTaskIds: [pairedProfile, peer].filter(Boolean).map((p) => p.raw.scope.taskId),
    legacy,
    admissionPrincipal:
      profile?.raw.roles.admission.id ?? pairedProfile?.raw.roles.admission.id ?? env.TASK_ADMISSION_KEY_ID,
    ...profile?.options,
    ...(dynamicRow && {
      verifyAdmissionExclusion: (binding) => {
        if (binding.phase) registry.assertReady(binding.start.devId, binding.start.claimIdentity);
        const proof = profile.options.verifyAdmissionExclusion(binding);
        if (!binding.phase) return proof;
        const row = registry.assertReady(binding.start.devId, binding.start.claimIdentity);
        if (!proof || proof.exclusive !== true || proof.binding !== binding)
          throw new HttpError(409, 'Dynamic admission held');
        return { ...proof, validUntil: Math.min(proof.validUntil, row.expires_at) };
      },
    }),
    authorityReceiptPrincipal: authorityHttp?.principal.id ?? dynamicPolicy?.authority.id,
    ...(scopedReconciliation && {
      scopedReconciliation,
      verifyReconciliationAuthority: scopedReconciliation.verifyAuthority,
      authorizeReconciliationController: scopedReconciliation.authorize,
      authorizeReconciliationControl: scopedReconciliation.authorize,
    }),
    workerNick: env.DEV_WORKER_NICK ?? 'OpenCode',
    files: {
      maxFile: Number(env.DEV_FILE_MAX_BYTES ?? 50 * 1024 ** 2),
      maxTotal: Number(env.DEV_FILES_MAX_BYTES ?? 5 * 1024 ** 3),
      minFree: config.minFreeBytes,
    },
  });
const dev = openProfile(pairedProfile);
const peerDev = peer && openProfile(peer);
const isPeer = (id) => Boolean(peer && String(peer.raw.scope.taskId) === id);
function runtimeFor(row, { handshake = false } = {}) {
  if (dynamicDevs.has(row.admission_id) && !handshake) return dynamicDevs.get(row.admission_id);
  const p = registry.profileForRow(row),
    profile = pairedRuntime(p, { handshake });
  const old = dynamicDevs.get(row.admission_id);
  if (old) {
    old.dev.sessions.close();
    old.dev.close();
    dynamicDevs.delete(row.admission_id);
  }
  const entry = { profile, http: openPairedHttp(profile), dev: openProfile(profile, row) };
  dynamicDevs.set(row.admission_id, entry);
  return entry;
}
if (dynamicPolicy) {
  registryDb = new DatabaseSync(path.join(config.dataDir, 'dev.db'));
  registryDb.exec('pragma busy_timeout=1000');
  registry = openEngineeringProvisioner(registryDb, dynamicPolicy, {
    workerNick: env.DEV_WORKER_NICK ?? 'OpenCode',
    activateProfile: (p) => {
      const row = registry.activeByTask(p.raw.scope.taskId);
      if (!row || row.admission_id !== p.raw.bridge.admissionId) throw new HttpError(409, 'Dynamic profile held');
      runtimeFor(row, { handshake: true });
    },
  });
  // Old active static claims must be recovered under their original role
  // composition, never silently replaced by a dynamic registration.
  if (
    registryDb.prepare("select 1 from sqlite_master where type='table' and name='ordinary_launch'").get() &&
    registryDb
      .prepare(
        "select 1 from ordinary_launch l where l.closed is null and not exists(select 1 from engineering_registration r where r.claim=l.claim and r.state='ready')",
      )
      .get()
  )
    throw Error('Outstanding old launch requires original recovery');
  for (const project of Object.keys(dynamicPolicy.authority.files)) registry.reader(project);
}
const taskDev = (id) => (isPeer(id) ? peerDev : dev);
const reports = openReports(config.dataDir, {
  maxTotal: Number(env.REPORTS_MAX_BYTES ?? 5 * 1024 ** 3),
  minFree: config.minFreeBytes,
});
const media = await openMedia(path.join(config.dataDir, 'media'), {
  maxFile: Number(env.MEDIA_FILE_MAX_BYTES ?? 25 * 1024 ** 2),
  maxTotal: Number(env.MEDIA_MAX_BYTES ?? 5 * 1024 ** 3),
  minFree: config.minFreeBytes,
});
/** Страница «Разработка» сайта: откуда пускать (CORS) и чей вход принимать */
const devSite = {
  origins: (env.DEV_ORIGINS ?? 'https://tfc-plans-fd2c.web.app,https://tfc-plans-fd2c.firebaseapp.com')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  projectId: env.FIREBASE_PROJECT_ID ?? 'tfc-plans-fd2c',
  /** номер проекта — задан, тогда со входом сайта обязателен и токен App Check */
  appCheckProject: env.APP_CHECK_PROJECT_NUMBER ?? '',
};

/** Standalone runtime: installed tools and explicit root/catalog; legacy site checkout only by opt-in. */
const here = path.dirname(fileURLToPath(import.meta.url));
const legacyBuild = !env.TFC_SCRIPTS_DIR && (env.PACK_LEGACY_SITE_CHECKOUT === '1' || !!env.REPO_DIR);
const inRepo = legacyBuild && fs.existsSync(path.join(here, '..', '..', 'scripts', 'pack.mjs'));
const repoDir = path.resolve(
  env.REPO_DIR ?? (inRepo ? path.join(here, '..', '..') : path.join(config.dataDir, 'repo')),
);
const packRoot = path.resolve(env.TFC_PACK_ROOT ?? config.dataDir);
const scripts = legacyBuild
  ? null
  : () =>
      scriptsRuntime({
        dir: env.TFC_SCRIPTS_DIR,
        version: env.TFC_SCRIPTS_VERSION,
      });
if (!legacyBuild) {
  // Scripts auth and paths are captured lazily on module import, not from a site checkout.
  process.env.TFC_PACK_ROOT = packRoot;
  process.env.TFC_FIREBASE_PROJECT ??= devSite.projectId;
}
const jobs = openJobs(config.dataDir, {
  generatedGate: generated,
  minFreeBytes: config.minFreeBytes,
  repoDir,
  scripts,
  workerFile: path.join(here, 'worker.mjs'),
  packRoot,
  managedRepo: legacyBuild && (env.REPO_MANAGED ? env.REPO_MANAGED === '1' : !inRepo && !env.REPO_DIR),
  repoUrl: env.REPO_URL ?? 'https://github.com/Jason1258t/tfc-plans.git',
  repoBranch: env.REPO_BRANCH ?? 'main',
  heapMb: Number(env.BUILD_HEAP_MB) || 0,
  timeoutMs: (Number(env.JOB_TIMEOUT_MIN) || 120) * 60_000,
});
const site = openSite(config.dataDir, {
  repoDir,
  scripts,
  addonCatalogFile:
    env.TFC_ADDON_CATALOG_FILE ?? (legacyBuild ? undefined : path.join(config.dataDir, 'addonsCatalog.json')),
  media,
  ttlMs: Number(env.SITE_CACHE_SEC ?? 300) * 1000,
  docsUrl: env.SITE_DOCS_URL, // для проверки на заглушке Firestore
});
const siteLogins = openSiteLogins(config.dataDir, {
  projectId: devSite.projectId,
  googleToken: site.googleToken,
});
const updates = await openUpdates(config.dataDir, store, site);
const printChecks = openPrintChecks(config.dataDir, { store, site });
/** После смены текущего снимка: собрать (off — нет) и как публиковать (по умолчанию — только пробно) */
const autoBuild = env.AUTO_BUILD !== 'off';
const autoPublish = PUBLISH.includes(env.AUTO_PUBLISH) ? env.AUTO_PUBLISH : 'dry-run';
const dataRoot = path.join(config.dataDir, 'data');
await fs.promises.mkdir(dataRoot, { recursive: true });
const SNAP_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const built = (id) => SNAP_RE.test(id ?? '') && fs.existsSync(path.join(dataRoot, id, '.build.json'));
const probeSecret = randomUUID();
const retention = await openGeneratedStorage({
  dataDir: config.dataDir,
  gate: generated,
  enabled: env.GENERATED_RETENTION_ENABLED === '1',
  references: () => ({
    ...structuredClone(store.channels()),
    ...jobs.generatedReferences(),
  }),
  acceptance: async (refs) => {
    const rollback = refs.history?.findLast((h) => h.id && h.id !== refs.current)?.id;
    if (!refs.current || !rollback || !retentionAuthorization) return { ok: false };
    const base = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${server.address().port}`;
    const headers = {
      Authorization: retentionAuthorization,
      'X-Generated-Probe': probeSecret,
    };
    const get = async (url) => {
      const response = await fetch(base + url, {
        headers,
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw Error(`Проверка API: ${response.status}`);
      return response;
    };
    const health = await (await get('/health')).json();
    if (!health.ok || health.current !== refs.current) return { ok: false };
    const checks = [];
    for (const id of [refs.current, rollback]) {
      const source = await (await get(`/pack/snapshots/${id}`)).json();
      if (source.id !== id) return { ok: false };
      const index = await (await get(`/data?snapshot=${id}`)).json();
      if (index.snapshot !== id || !index.files?.length) return { ok: false };
      // Реальный historical GET: сверяем все опубликованные байты, потоково и без записи на диск.
      let bytes = 0;
      for (const file of index.files) {
        const response = await get(`/data/${id}/${file.path.split('/').map(encodeURIComponent).join('/')}`);
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of response.body) {
          hash.update(chunk);
          size += chunk.length;
        }
        if (size !== file.size || hash.digest('hex') !== file.sha256) return { ok: false };
        bytes += size;
      }
      checks.push({ id, files: index.files.length, bytes });
    }
    return { ok: true, checkedAt: new Date().toISOString(), checks };
  },
});
let retentionAuthorization = null;

// ---------------------------------------------------------------- доступ

/** Кто пришёл: { id, name, role } или 401/403 */
async function authorize(req, role) {
  const who = await keys.check(req.headers.authorization);
  if (!who) throw new HttpError(401, 'Нужен ключ: Authorization: Bearer <ключ>');
  if (role === 'admin' && who.role !== 'admin') throw new HttpError(403, 'Нужен ключ администратора');
  if (role === 'worker' && who.role !== 'admin' && who.role !== 'worker')
    throw new HttpError(403, 'Нужен ключ исполнителя проверки печати или администратора');
  // Ключ исполнителя вне очереди проверки — только чтение (и пачка мелких файлов снимка для pack:fetch)
  if (who.role === 'worker' && role !== 'worker' && req.method !== 'GET' && !WORKER_POST.has(req.url?.split('?')[0]))
    throw new HttpError(403, 'Ключ исполнителя: только чтение сборки, очередь проверки и канал воркера');
  return who;
}
/** Где ключ исполнителя пишет помимо очереди проверки: пачка файлов снимка и канал OpenCode Worker (роль в нём проверяет lib/dev-session.mjs) */
const WORKER_POST = new Set(['/blobs/pack', '/dev/worker', '/dev/worker/session']);

/** Вход сайта: ID-токен Firebase (+ App Check) → его поля; token — сам JWT */
async function siteClaims(req, token) {
  try {
    const c = await verifyIdTokenClaims(token, devSite.projectId);
    if (devSite.appCheckProject) await verifyAppCheck(req.headers['x-firebase-appcheck'], devSite.appCheckProject);
    return c;
  } catch (e) {
    throw new HttpError(401, `Вход сайта не принят: ${e.message}`);
  }
}

/**
 * Задачи разработки: ключ сервера сборки любой роли или ID-TOKEN входа сайта (+ App Check).
 * Вход в дев-раздел уже требует Firebase-авторизацию, поэтому достаточно валидного ID-токена —
 * отдельный ключ сервера сборки для управления воркером не требуется.
 * JWT отличаем по виду: три части через точку.
 */
async function authorizeDev(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  if (m && m[1].split('.').length === 3) {
    const c = await siteClaims(req, m[1]);
    // Вход в дев-раздел уже требует Firebase-авторизацию — достаточно валидного ID-токена.
    // Дополнительно лочить по ключу сервера сборки не имеет смысла: без входа в дев-раздел сюда и так не попасть.
    return {
      id: c.sub,
      name: c.keyName ?? 'сайт',
      role: c.role ?? 'site',
      player: c.player === true,
      via: 'site',
    };
  }
  return { ...(await authorize(req, 'player')), via: 'key' };
}

function devCors(req, res, { allowPut = false } = {}) {
  const origin = req.headers.origin;
  // dev-сервер сайта на любом порту (у агентов и превью порты разные); вход всё равно по токену Firebase
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin ?? '');
  if (!origin || !(local || devSite.origins.includes(origin))) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', allowPut ? 'PUT, OPTIONS' : 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, X-Firebase-AppCheck, X-File-Name, X-File-Sha256, X-File-By, X-File-Meta',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

/** Сделать снимок текущим ({ id } или { rollback: true }) и поставить сборку данных сайта */
async function makeCurrent(body, by) {
  const release = generated.enter('activation');
  try {
    const r = await store.setCurrent(body, by);
    console.log(`★ текущий снимок ${r.previous ?? '—'} → ${r.current} — ${by}`);
    if (autoBuild) {
      // Уже собранный (откат) — только публикация; новый — сборка и публикация
      const kind = built(r.current) ? 'publish' : 'build';
      if (kind === 'build' || autoPublish !== 'none')
        // Живая выкладка — только свежим кодом разборщиков: старый код собрал бы неполные данные (2026-10-22)
        r.job = (
          await jobs.enqueue({
            kind,
            snapshot: r.current,
            publish: autoPublish,
            pull: kind === 'build' && autoPublish === 'live',
            by,
          })
        ).id;
    }
    return r;
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- HTTP

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

/** Тело как есть (отчёт tfc report, до 25 МБ) */
async function readRawBody(req, max) {
  const len = Number(req.headers['content-length']);
  if (Number.isFinite(len) && len > max) throw new HttpError(413, 'Слишком большой файл');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, 'Слишком большой файл');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, max = config.maxJsonBody) {
  const len = Number(req.headers['content-length']);
  if (Number.isFinite(len) && len > max) throw new HttpError(413, 'Слишком большой запрос');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, 'Слишком большой запрос');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    throw new HttpError(400, 'Тело запроса — не JSON');
  }
}

/** Отдача файла; один диапазон Range — чтобы оборванная закачка большого jar продолжалась, а не шла заново */
function sendBlob(req, res, sha) {
  const size = store.blobSize(sha);
  const etag = `"${sha}"`;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes',
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else start = Math.max(0, size - Number(range[2])); // bytes=-N — последние N байт
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !size) return res.end();
  fs.createReadStream(store.blobPath(sha), { start, end })
    .on('error', () => res.destroy())
    .pipe(res);
}

/** Пакет: сколько файлов и байт за раз и какой файл ещё считается мелким (крупные — /blobs/:sha256 с докачкой) */
const PACK_FILES = 5000;
const PACK_BYTES = 64 * 1024 ** 2;
const PACK_BLOB = 4 * 1024 ** 2;

/**
 * Мелкие файлы одним ответом: тысячи конфигов и скриптов KubeJS по запросу на каждый шли минутами. Тело — gzip
 * (сжимаем сами: Caddy не сжимает octet-stream) из записей «sha256 (64 символа) + размер (12 цифр) + содержимое».
 */
async function sendPack(res, list) {
  if (!Array.isArray(list) || !list.length || list.length > PACK_FILES)
    throw new HttpError(400, `sha256 — непустой массив до ${PACK_FILES}`);
  const shas = [...new Set(list)];
  let total = 0;
  for (const sha of shas) {
    if (!SHA256_RE.test(sha ?? '')) throw new HttpError(400, 'sha256 — 64 строчных шестнадцатеричных символа');
    if (!store.hasBlob(sha)) throw new HttpError(404, `Нет файла ${sha}`);
    const size = store.blobSize(sha);
    if (size > PACK_BLOB) throw new HttpError(400, `Файл ${sha} больше ${PACK_BLOB} Б — его качают отдельно`);
    total += size;
  }
  if (total > PACK_BYTES) throw new HttpError(413, `Пакет больше ${PACK_BYTES} Б — разбейте на части`);
  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Cache-Control': 'no-store',
  });
  // Генератор в pipeline: клиент оборвал связь — чтение файлов прекращается, а не ждёт drain вечно
  await pipeline(
    async function* () {
      for (const sha of shas) {
        yield Buffer.from(`${sha}${String(store.blobSize(sha)).padStart(12, '0')}`);
        yield* fs.createReadStream(store.blobPath(sha));
      }
    },
    zlib.createGzip({ level: 6 }),
    res,
  );
}

/** Заголовок, закодированный encodeURIComponent (имя файла по-русски) */
function uriHeader(req, name) {
  const v = req.headers[name];
  if (v === undefined) return undefined;
  try {
    return decodeURIComponent(String(v));
  } catch {
    throw new HttpError(400, `${name} — строка в encodeURIComponent`);
  }
}

/**
 * Вложения задач разработки (lib/dev-files.mjs). Загрузка: тело — сам файл, X-File-Name и X-File-By —
 * encodeURIComponent, X-File-Sha256 — хеш содержимого; ключ администратора может задать X-File-Id и X-File-Created
 * (перенос из Firestore с прежними id). Отдача — всегда как скачивание: чужой HTML/SVG не исполнится.
 */
async function devFileRoute(req, res, [kind, id, sub, more], who) {
  if (kind === 'tasks' && id && sub === 'files' && !more) {
    const t = dev.getTask(id);
    if (req.method === 'GET') return (json(res, 200, { files: dev.files.list(t.id) }), true);
    if (req.method !== 'POST') return false;
    const by = uriHeader(req, 'x-file-by')?.trim();
    const admin = who.role === 'admin';
    const r = await dev.files.put(t.id, req, {
      name: uriHeader(req, 'x-file-name'),
      type: req.headers['content-type'],
      sha256: req.headers['x-file-sha256'],
      length: req.headers['content-length'] === undefined ? NaN : Number(req.headers['content-length']),
      by: by && by.length >= 2 && by.length <= 24 ? by : who.name,
      ...(admin && req.headers['x-file-id'] && { id: String(req.headers['x-file-id']) }),
      ...(admin &&
        req.headers['x-file-created'] && {
          createdAt: Number(req.headers['x-file-created']),
        }),
    });
    if (!r.existed) console.log(`+ dev #${t.id} вложение ${r.file.id} «${r.file.name}» ${r.file.size} Б — ${who.name}`);
    return (json(res, r.existed ? 200 : 201, r), true);
  }
  if (kind !== 'files' || !id || more) return false;
  if (!sub && req.method === 'GET') return (json(res, 200, { file: dev.files.get(id) }), true);
  if (!sub && req.method === 'DELETE') {
    const by = uriHeader(req, 'x-file-by')?.trim();
    const f = dev.files.remove(id, by && by.length >= 2 && by.length <= 24 ? by : who.name);
    console.log(`− dev #${f.task} вложение ${f.id} «${f.name}» — ${who.name}`);
    return (json(res, 200, { ok: true, file: f }), true);
  }
  if (sub === 'content' && (req.method === 'GET' || req.method === 'HEAD')) {
    const f = dev.files.get(id);
    const inline = /^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(f.type);
    res.writeHead(200, {
      'Content-Type': inline ? f.type : 'application/octet-stream',
      'Content-Length': f.size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      ETag: `"${f.sha256}"`,
    });
    if (req.method === 'HEAD') return (res.end(), true);
    fs.createReadStream(dev.files.path(id))
      .on('error', () => res.destroy())
      .pipe(res);
    return true;
  }
  return false;
}

async function handle(req, res) {
  if (Object.hasOwn(req.headers, PROVISIONER_HEADER) || req.url?.startsWith('/task-provisioner/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (!registry) throw new HttpError(404, 'Dynamic engineering disabled');
    if (
      [
        'authorization',
        ADMISSION_HEADER,
        AUTHORITY_HEADER,
        PAIRED_HEADER,
        SCOPED_HEADER,
        DAILY_REPORT_AUTH_HEADER,
        queueHeader,
        'x-firebase-appcheck',
      ].some((h) => Object.hasOwn(req.headers, h))
    )
      throw new HttpError(403, 'Mixed authorities');
    const action = registry.authorize(req);
    const body = await readJsonBody(req, 65536);
    const result = registry[action](body);
    if (action === 'release') {
      const old = dynamicDevs.get(result.admissionId);
      if (old) {
        old.dev.sessions.close();
        old.dev.close();
        dynamicDevs.delete(result.admissionId);
      }
    }
    return json(res, 200, result);
  }
  if ((req.headers.authorization ?? '').startsWith('Bearer tfcv_'))
    throw new HttpError(403, 'Dedicated provisioner entry required');
  if (Object.hasOwn(req.headers, PAIRED_HEADER) || req.url?.startsWith('/task-paired/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (!pairedHttp && !registry) throw new HttpError(404, 'Выбранный независимый профиль выключен');
    if (
      [
        'authorization',
        ADMISSION_HEADER,
        AUTHORITY_HEADER,
        SCOPED_HEADER,
        DAILY_REPORT_AUTH_HEADER,
        queueHeader,
        'x-firebase-appcheck',
      ].some((h) => Object.hasOwn(req.headers, h))
    )
      throw new HttpError(403, 'Смешанные полномочия');
    if (registry) {
      if (req.url === '/task-paired/v1/worker/reconciliation-capability') {
        const ready = registry.activeRows().filter((r) => r.state === 'ready');
        if (!ready.length) throw new HttpError(409, 'No ready engineering registration');
        let result;
        for (const row of ready) {
          const entry = runtimeFor(row);
          const { parts, params, who } = entry.http.authorize(req);
          const [status, value] = await entry.dev.route('GET', parts, params, null, who);
          if (status !== 200 || (result && JSON.stringify(result) !== JSON.stringify(value)))
            throw new HttpError(409, 'Dynamic capabilities differ');
          result = value;
        }
        return json(res, 200, result);
      }
      const m = /^\/task-paired\/v1\/tasks\/([1-9]\d*)\/([a-z-]+)(?:\?.*)?$/.exec(req.url);
      const row = m && registry.activeByTask(Number(m[1]));
      if (!row || (row.state !== 'ready' && m[2] !== 'reconciliation-no-start'))
        throw new HttpError(409, 'Dynamic profile held');
      if (m[2] === 'reconcile-launch') registry.assertReady(row.task_id, row.claim);
      const entry = runtimeFor(row);
      const { parts, params, post, who } = entry.http.authorize(req);
      const body = post ? await readJsonBody(req, pairedBodyLimit(entry.profile, parts[2])) : null;
      if (post) entry.http.checkBody(body, who, parts);
      const [status, result] = await entry.dev.route(post ? 'POST' : 'GET', parts, params, body, who);
      return json(res, status, result);
    }
    const usePeer = isPeer(/^\/task-paired\/v1\/tasks\/([1-9]\d*)\//.exec(req.url)?.[1]);
    const http = usePeer ? peerHttp : pairedHttp;
    const { parts, params, post, who } = http.authorize(req);
    const body = post ? await readJsonBody(req, pairedBodyLimit(usePeer ? peer : pairedProfile, parts[2])) : null;
    if (post) http.checkBody(body, who, parts);
    const method = post ? 'POST' : 'GET';
    const [status, result] = await taskDev(parts[1]).route(method, parts, params, body, who);
    if (peerDev && parts[0] === 'worker') {
      const [code, other] = await peerDev.route(method, parts, params, body, who);
      if (code !== status || JSON.stringify(other) !== JSON.stringify(result))
        throw new HttpError(409, 'Возможности исполнителей различаются');
    }
    return json(res, status, result);
  }
  if ((req.headers.authorization ?? '').startsWith('Bearer tfcp_')) {
    res.setHeader('Cache-Control', 'no-store');
    throw new HttpError(403, 'Ключ закрытой роли требует отдельного входа');
  }

  if (Object.hasOwn(req.headers, AUTHORITY_HEADER) || req.url?.startsWith('/task-authority/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (!authorityHttp && !registry) throw new HttpError(404, 'Чтение квитанций выключено');
    if (
      [
        'authorization',
        ADMISSION_HEADER,
        SCOPED_HEADER,
        DAILY_REPORT_AUTH_HEADER,
        queueHeader,
        'x-firebase-appcheck',
      ].some((h) => Object.hasOwn(req.headers, h))
    )
      throw new HttpError(403, 'Смешанные полномочия');
    if (registry) {
      const first = registry.reader(Object.keys(dynamicPolicy.authority.files)[0]);
      const { parts, params, post } = first.authorize(req);
      const body = post ? await readJsonBody(req, 16384) : null;
      if (post) registry.reader(body?.request?.project); // exact approved project, same authority credential
      const [status, result] = await dev.route(post ? 'POST' : 'GET', parts, params, body, first.principal);
      registry.reader(result?.verifiedRequest?.project ?? result?.startReceipt?.project).checkResult(result);
      return json(res, status, result);
    }
    const reader =
      engineeringPeer && isPeer(/^\/task-authority\/v1\/tasks\/([1-9]\d*)\//.exec(req.url)?.[1])
        ? peerAuthorityHttp
        : authorityHttp;
    const { parts, params, post } = reader.authorize(req);
    const body = post ? await readJsonBody(req, 16384) : null;
    const [status, result] = await taskDev(parts[1]).route(
      post ? 'POST' : 'GET',
      parts,
      params,
      body,
      reader.principal,
    );
    reader.checkResult(result);
    return json(res, status, result);
  }
  if ((req.headers.authorization ?? '').startsWith('Bearer tfcu_')) {
    res.setHeader('Cache-Control', 'no-store');
    throw new HttpError(403, 'Ключ чтения квитанций требует отдельного входа');
  }
  if (queueHeader in req.headers || req.url?.startsWith('/task-queue/')) {
    if (!queueAccess) throw new HttpError(404, 'Команды очереди выключены');
    if (
      ['authorization', ADMISSION_HEADER, SCOPED_HEADER, DAILY_REPORT_AUTH_HEADER, 'x-firebase-appcheck'].some(
        (h) => h in req.headers,
      )
    )
      throw new HttpError(403, 'Смешанные полномочия');
    queueAccess.authorize(req);
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/task-queue/v1/capabilities')
      return json(res, 200, queueCapabilities(await readJsonBody(req, 4096), queueAccess));
    return json(res, 200, dev.queueCommand(await readJsonBody(req, 65536), queueAccess));
  }
  // Отдельный вход до обычной авторизации, сверки, прокси и нормализации пути.
  if (Object.hasOwn(req.headers, ADMISSION_HEADER) || req.url?.startsWith('/task-admission/')) {
    if (!admissionHttp && !registry) throw new HttpError(404, 'Служебный допуск выключен');
    if (
      [
        'authorization',
        SCOPED_HEADER,
        DAILY_REPORT_AUTH_HEADER,
        ...(registry ? [PAIRED_HEADER, AUTHORITY_HEADER, queueHeader, 'x-firebase-appcheck'] : []),
      ].some((h) => Object.hasOwn(req.headers, h))
    )
      throw new HttpError(403, 'Ключ допуска нельзя совмещать с другими ключами');
    if (registry) {
      const m = /^\/task-admission\/v1\/tasks\/([1-9]\d*)\/(start-admitted|admitted-receipt)$/.exec(req.url);
      const row = m && registry.activeByTask(Number(m[1]));
      if (!row || row.state !== 'ready') throw new HttpError(409, 'Dynamic admission held');
      if (m[2] === 'start-admitted') registry.assertReady(row.task_id, row.claim);
      const entry = runtimeFor(row),
        scopedAdmission = entry.profile.admission;
      const parts = scopedAdmission.authorize(req),
        body = await readJsonBody(req, 16384);
      scopedAdmission.checkBody(body);
      const [status, result] = await entry.dev.route(
        'POST',
        parts,
        new URLSearchParams(),
        body,
        scopedAdmission.principal,
      );
      return json(res, status, result);
    }
    const scopedAdmission =
      engineeringPeer && isPeer(/^\/task-admission\/v1\/tasks\/([1-9]\d*)\//.exec(req.url)?.[1])
        ? peer.admission
        : admissionHttp;
    const parts = scopedAdmission.authorize(req);
    const body = await readJsonBody(req, 16384);
    scopedAdmission.checkBody(body);
    const [status, result] = await taskDev(parts[1]).route(
      'POST',
      parts,
      new URLSearchParams(),
      body,
      scopedAdmission.principal,
    );
    return json(res, status, result);
  }
  if (Object.hasOwn(req.headers, SCOPED_HEADER)) {
    if (Object.hasOwn(req.headers, DAILY_REPORT_AUTH_HEADER))
      throw new HttpError(403, 'Служебные ключи нельзя совмещать');
    if (!scopedReconciliation) throw new HttpError(404, 'Служебная сверка попытки недоступна');
    const scoped = scopedReconciliation.authorizeRequest(req);
    if (scoped.proof) {
      const body = await readJsonBody(req, 4096);
      if (scopedReconciliation.proofReplay(body)) return json(res, 200, { recorded: true });
      const { devId, claimIdentity, fence } = body;
      const c = scopedReconciliation;
      const [status, payload] = await dev.route(
        'GET',
        ['tasks', String(devId), 'reconciliation-fence'],
        new URLSearchParams({ claimIdentity }),
        null,
        c.principal,
      );
      if (status !== 200 || payload.fence !== fence) throw new HttpError(409, 'Привязка попытки изменилась');
      const created = c.putProof(body);
      return json(res, created ? 201 : 200, { recorded: true });
    }
    const body = scoped.post ? await readJsonBody(req, 4096) : null;
    if (scoped.post) scopedReconciliation.checkBody(scoped.parts[2], body);
    const [status, out] = await dev.route(req.method, scoped.parts, scoped.params, body, scoped.principal);
    return json(res, status, out);
  }
  if (/^Bearer tfcr_/.test(req.headers.authorization ?? ''))
    throw new HttpError(403, 'Служебный ключ сверки не допускается в общем заголовке');
  // The legacy proxy forwards standard Authorization but never the dedicated header.
  if (Object.hasOwn(req.headers, DAILY_REPORT_AUTH_HEADER)) {
    if (!isDailyReportWrite(req) || Object.hasOwn(req.headers, 'authorization'))
      throw new HttpError(403, 'Служебный ключ разрешает только отдельную доставку сводки');
    const who = await dailyReportKeys.check(req.headers[DAILY_REPORT_AUTH_HEADER]);
    if (!who) throw new HttpError(401, 'Ключ сводок не принят');
    const body = await readJsonBody(req, 96 * 1024);
    const [status, out] = await dev.route('POST', ['daily-reports'], new URLSearchParams(), body, {
      ...who,
      via: 'daily-report-key',
    });
    return json(res, status, out);
  }
  if (isDailyReportCredential(req.headers.authorization))
    throw new HttpError(403, 'Служебный ключ сводок не допускается в общем заголовке');
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  const route = `${req.method} /${parts[0] ?? ''}${parts[1] ? `/${parts[1]}` : ''}`;

  if (parts[0] === 'admin' && parts[1] === 'generated-retention') {
    await authorize(req, 'admin');
    if (req.method !== 'POST' || parts.length !== 3)
      throw new HttpError(405, 'Нужен POST и действие plan/quarantine/recover/purge');
    const body = (await readJsonBody(req)) ?? {};
    const action = parts[2];
    if (action === 'plan') return json(res, 200, await retention.plan());
    // Запрос операции сериализуется отдельно от request/job gate; токен нужен только локальным API probes.
    if (retentionAuthorization) throw new HttpError(409, 'Другая операция retention уже выполняется');
    retentionAuthorization = req.headers.authorization;
    try {
      if (action === 'quarantine') return json(res, 200, await retention.quarantine(body));
      if (action === 'recover') return json(res, 200, await retention.recover(body));
      if (action === 'purge') return json(res, 200, await retention.purge(body));
      throw new HttpError(404, 'Нет такого действия retention');
    } finally {
      retentionAuthorization = null;
    }
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    const s = store.stats();
    const disk = await fs.promises.statfs(dataRoot);
    return json(res, 200, {
      ok: true,
      current: s.current,
      snapshots: s.snapshots,
      blobs: s.blobs,
      bytes: s.bytes,
      generatedRetention: {
        enabled: env.GENERATED_RETENTION_ENABLED === '1',
        disk: {
          freeBytes: disk.bavail * disk.bsize,
          minFreeBytes: config.minFreeBytes,
          lowSpace: disk.bavail * disk.bsize < config.minFreeBytes,
        },
        ...generated.state(),
      },
    });
  }

  if (req.method === 'GET' && url.pathname === '/auth/me') {
    return json(res, 200, await authorize(req, 'player'));
  }

  // --- вход сайта ключом игрока: отметка на анонимном пользователе Firebase
  if (url.pathname === '/site/login' || url.pathname === '/site/logout') {
    devCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Метод не поддерживается');
    if (url.pathname === '/site/logout') {
      const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (!m) throw new HttpError(401, 'Нужен ID-токен сайта');
      const c = await siteClaims(req, m[1]);
      await siteLogins.logout(c.sub);
      return json(res, 200, { ok: true });
    }
    const who = await authorize(req, 'player');
    const body = await readJsonBody(req);
    const c = await siteClaims(req, String(body?.idToken ?? ''));
    const r = await siteLogins.login(who, c.sub);
    console.log(`→ вход сайта ${c.sub.slice(0, 8)}… ключом «${who.name}» (${who.role})`);
    return json(res, 200, r);
  }

  // Перенос очереди всегда проверяется и проксируется здесь, даже при включённом старом /dev proxy.
  if (isQueueExecutorNamespace(req.url ?? '/', url.pathname)) {
    const queueId = parseQueueExecutorPath(req);
    devCors(req, res, { allowPut: true });
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const who = await authorizeDev(req);
    if (!isExecutorControlAdmin(who)) throw new HttpError(403, 'Нужен администратор для переноса в очереди');
    legacy?.ready();
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? ''))
      throw new HttpError(400, 'Нужно JSON-тело команды');
    const transferBody = await readJsonBody(req, 2048).catch((error) => {
      if (error.status === 413) throw new HttpError(400, 'Слишком большая команда переноса');
      throw error;
    });
    const command = parseQueueExecutorBody(transferBody);
    legacy?.ready();
    return json(res, 200, await relayQueueExecutor(queueId, command));
  }

  // The new scoped command belongs to pack-server even with the legacy /dev proxy enabled.
  if (isExecutorControlNamespace(req.url ?? '/', url.pathname)) {
    devCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const who = await authorizeDev(req);
    if (!isExecutorControlAdmin(who)) throw new HttpError(403, 'Нужен администратор для управления исполнителем');
    legacy?.ready();
    const [id, action] = parseExecutorControl(req);
    const [status, out] = await dev.route(req.method, ['worker', 'executors', id, action], url.searchParams, null, who);
    return json(res, status, out);
  }

  // --- compatibility proxy: pack server больше не владеет worker_snapshot / worker_sessions,
  //     все запросы /dev/* перенасляются на OCW сервер, пока прокси включён (OCW_PROXY_BASE).
  //     Срок удаления — после переключения клиента/воркера на конфигурацию OCW сервера
  //     (задача #821, чек-лист п.4).
  if (config.ocwProxyBase && parts[0] === 'dev') {
    devCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (isAttachmentWrite(req.method, parts)) {
      await authorizeAttachmentRequest(req.method, parts, () => authorizeDev(req));
    }
    const forwarded = await proxyDev(req, res, config.ocwProxyBase);
    if (forwarded) return;
  }

  // --- проверка печати схем: сайт читает, исполнитель на стенде берёт пачки и шлёт итоги
  if (parts[0] === 'print-checks') {
    devCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && parts.length === 1) {
      await authorizeDev(req);
      return json(res, 200, await printChecks.status());
    }
    const action = {
      claim: 'claim',
      progress: 'progress',
      result: 'finish',
      recheck: 'recheck',
    }[parts[1]];
    if (req.method !== 'POST' || parts.length !== 2 || !action) throw new HttpError(404, 'Нет такого адреса');
    const who = await authorize(req, action === 'recheck' ? 'admin' : 'worker');
    return json(res, 200, await printChecks[action](await readJsonBody(req), who));
  }

  // --- общее хранилище медиа сайта; авторизация та же, что у dev-вложений
  if (parts[0] === 'files') {
    devCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    await authorizeAttachmentRequest(req.method, parts, () => authorizeDev(req));
    return media.route(req, res, parts.map(decodeURIComponent));
  }

  // --- задачи разработки
  if (parts[0] === 'dev') {
    devCors(req, res, {
      allowPut: !!legacy && url.pathname === '/dev/worker/maintenance',
    });
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const who = await authorizeAttachmentRequest(req.method, parts, () => authorizeDev(req));
    const devPath = parts.slice(1).map(decodeURIComponent);
    legacy?.check(req.method, devPath, who);
    if (await devFileRoute(req, res, devPath, who)) return;
    // Пауза/возобновление, техстатус и обновление CLI — не канал сессий, идут напрямую в dev.route.
    const skipSession =
      devPath[0] === 'worker' &&
      devPath[1] &&
      ['pause', 'resume', 'maintenance', 'opencode-update'].includes(devPath[1]);
    // Канал сессий воркера держит ответ открытым (SSE) — тело читает сам и только для своих POST
    if (
      !skipSession &&
      (await dev.sessions.route(req, res, devPath, url.searchParams, who, async () => {
        const body = await readJsonBody(req);
        legacy?.check(req.method, devPath, who);
        return body;
      }))
    )
      return;
    const body =
      req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT' ? await readJsonBody(req) : null;
    const [status, out] = await dev.route(
      req.method,
      parts.slice(1).map(decodeURIComponent),
      url.searchParams,
      body,
      who,
    );
    if (req.method !== 'GET' && status < 300 && out?.task)
      console.log(`✎ dev #${out.task.id} ${req.method} ${out.task.status} — ${body?.by ?? who.name} (${who.name})`);
    return json(res, status, out);
  }

  // --- блобы
  if (parts[0] === 'blobs' && parts.length === 2) {
    const sha = parts[1];
    if (sha === 'missing' && req.method === 'POST') {
      await authorize(req, 'admin');
      const body = await readJsonBody(req);
      return json(res, 200, { missing: store.missing(body?.sha256) });
    }
    if (sha === 'pack' && req.method === 'POST') {
      await authorize(req, 'player');
      return sendPack(res, (await readJsonBody(req))?.sha256);
    }
    if (!SHA256_RE.test(sha)) throw new HttpError(400, 'sha256 — 64 строчных шестнадцатеричных символа');
    if (req.method === 'GET' || req.method === 'HEAD') {
      await authorize(req, 'player');
      if (!store.hasBlob(sha)) throw new HttpError(404, 'Нет такого файла');
      return sendBlob(req, res, sha);
    }
    if (req.method === 'PUT') {
      const who = await authorize(req, 'admin');
      const len = req.headers['content-length'] === undefined ? NaN : Number(req.headers['content-length']);
      const r = await store.putBlob(sha, req, len);
      if (!r.existed) console.log(`+ blob ${sha.slice(0, 12)}… ${r.size} Б — ${who.name}`);
      return json(res, r.existed ? 200 : 201, r);
    }
    throw new HttpError(405, 'Метод не поддерживается');
  }

  // --- снимки
  if (parts[0] === 'pack') {
    if (route === 'GET /pack/current' && parts.length === 2) {
      await authorize(req, 'player');
      const snap = await store.getCurrent();
      return snap ? json(res, 200, snap) : json(res, 404, { error: 'Текущего снимка ещё нет' });
    }
    if (route === 'POST /pack/current' && parts.length === 2) {
      const who = await authorize(req, 'admin');
      return json(res, 200, await makeCurrent(await readJsonBody(req), who.name));
    }
    if (parts[1] === 'snapshots' && parts.length === 2) {
      if (req.method === 'GET') {
        await authorize(req, 'player');
        return json(res, 200, {
          current: store.channels().current,
          snapshots: store.listSnapshots(),
        });
      }
      if (req.method === 'POST') {
        const who = await authorize(req, 'admin');
        const snap = await store.createSnapshot(await readJsonBody(req), who.name);
        console.log(`+ снимок ${snap.id}: ${snap.fileCount} файлов, ${snap.totalSize} Б — ${who.name}`);
        return json(res, 201, snap);
      }
    }
    if (parts[1] === 'snapshots' && parts.length === 3 && req.method === 'GET') {
      await authorize(req, 'player');
      const snap = await store.getSnapshot(parts[2]);
      return snap ? json(res, 200, snap) : json(res, 404, { error: 'Нет такого снимка' });
    }
  }

  // --- датапаки: административный перенос с проверкой ревизии и текущего снимка
  if (route === 'POST /admin/datapacks') {
    const who = await authorize(req, 'admin');
    const body = await readJsonBody(req);
    const snap = await changeDatapacks(store, site, body, who);
    return json(res, 201, {
      snapshot: snap.id,
      ...(await makeCurrent({ id: snap.id, base: body.base }, who.name)),
    });
  }

  // --- ключи
  if (parts[0] === 'admin' && parts[1] === 'keys') {
    const who = await authorize(req, 'admin');
    if (parts.length === 2 && req.method === 'GET') return json(res, 200, await keys.list());
    if (parts.length === 2 && req.method === 'POST') {
      const body = await readJsonBody(req);
      const k = await keys.add(body?.name, body?.role ?? 'player', who.name);
      console.log(`+ ключ ${k.id} «${k.name}» (${k.role}) — ${who.name}`);
      return json(res, 201, k);
    }
    if (parts.length === 3 && req.method === 'DELETE') {
      const k = await keys.revoke(parts[2]);
      const site = await siteLogins.revokeKey(k.id);
      console.log(`− ключ ${k.id} «${k.name}» (${k.role}) — ${who.name}; входов сайта снято: ${site.cleared}`);
      return json(res, 200, { ok: true, revoked: k, site });
    }
  }

  // --- толстые установщики NeoForge: хост заливает блоб, программа качает отсюда, а не с maven
  if (parts[0] === 'neoforge' && parts.length === 2 && req.method === 'GET') {
    await authorize(req, 'player');
    const r = await neoforge.get(parts[1]);
    return r ? json(res, 200, r) : json(res, 404, { error: `Нет установщика NeoForge ${parts[1]}` });
  }
  if (route === 'GET /admin/neoforge' && parts.length === 2) {
    await authorize(req, 'admin');
    return json(res, 200, { installers: await neoforge.list() });
  }
  if (route === 'POST /admin/neoforge' && parts.length === 2) {
    const who = await authorize(req, 'admin');
    const r = await neoforge.put(await readJsonBody(req), who.name);
    console.log(`+ установщик NeoForge ${r.version} ${r.sha256.slice(0, 12)}… — ${who.name}`);
    return json(res, 200, r);
  }

  // --- версии аддонов: jar заливают блобом (PUT /blobs/:sha256), здесь — запись версии на сайте
  if (route === 'POST /admin/addons' && parts.length === 2) {
    const who = await authorize(req, 'admin');
    const body = (await readJsonBody(req)) ?? {};
    if (!SHA256_RE.test(body.sha256 ?? '')) throw new HttpError(400, 'sha256 — 64 строчных шестнадцатеричных символа');
    if (!store.hasBlob(body.sha256)) throw new HttpError(409, 'Сначала залейте jar (PUT /blobs/<sha256>)');
    const r = await site.registerAddonVersion(body, who.name);
    console.log(`${r.created ? '+' : '='} аддон ${r.id} ${body.sha256.slice(0, 12)}… — ${who.name}`);
    return json(res, r.created ? 201 : 200, r);
  }

  // --- правки конфигов от агента: хост применяет их у себя (tfc admin changes) и отмечает итог
  if (parts[0] === 'admin' && parts[1] === 'changes') {
    const who = await authorize(req, 'admin');
    if (parts.length === 2 && req.method === 'GET') return json(res, 200, { changes: await site.configChanges() });
    if (parts.length === 3 && req.method === 'POST') {
      const r = await site.setConfigChange(parts[2], (await readJsonBody(req)) ?? {}, who.name);
      console.log(`✎ правка конфигов ${r.id}: ${r.status} — ${who.name}`);
      return json(res, 200, r);
    }
  }

  // --- предложенные обновления сборки: автор выкладывает, хост забирает к себе и одобряет (tfc admin updates)
  if (parts[0] === 'admin' && parts[1] === 'updates') {
    const who = await authorize(req, 'admin');
    if (parts.length === 2 && req.method === 'GET') return json(res, 200, { updates: await updates.list() });
    if (parts.length === 2 && req.method === 'POST') {
      const u = await updates.create(await readJsonBody(req), who.name);
      console.log(`✎ обновление ${u.id}: ${u.files.length} файлов, убрать ${u.remove.length} — ${who.name}`);
      return json(res, 201, u);
    }
    if (parts.length === 3 && req.method === 'GET') {
      const u = await updates.get(parts[2]);
      return u ? json(res, 200, u) : json(res, 404, { error: 'Нет такого обновления' });
    }
    if (parts.length === 4 && req.method === 'POST' && parts[3] === 'approve') {
      const body = (await readJsonBody(req)) ?? {};
      const r = await updates.approve(parts[2], who.name, {
        force: body.force === true,
        // base: пока одобряли, сборку могли поменять — новый снимок её не перекроет
        activate: (s) => makeCurrent({ id: s.id, base: s.parent }, who.name),
      });
      console.log(`✔ обновление ${parts[2]} → снимок ${r.snapshot.id} — ${who.name}`);
      return json(res, 200, r);
    }
    if (parts.length === 4 && req.method === 'POST' && parts[3] === 'reject') {
      const u = await updates.reject(parts[2], who.name, ((await readJsonBody(req)) ?? {}).reason);
      console.log(`✘ обновление ${u.id} отклонено — ${who.name}`);
      return json(res, 200, u);
    }
  }

  // --- сборка данных и публикация
  if (route === 'POST /admin/rebuild' || route === 'POST /admin/publish') {
    const who = await authorize(req, 'admin');
    const body = (await readJsonBody(req)) ?? {};
    const current = store.channels().current;
    const snapshot = body.snapshot ?? current;
    if (!snapshot || !(await store.getSnapshot(snapshot))) throw new HttpError(404, 'Нет такого снимка');
    const isPublish = parts[1] === 'publish';
    // Публикация по умолчанию — пробная: настоящая только явно (publish: 'live' / dryRun: false)
    const publish = isPublish ? (body.dryRun === false ? 'live' : 'dry-run') : (body.publish ?? autoPublish);
    if (publish === 'live' && snapshot !== current)
      throw new HttpError(409, 'Публиковать можно только текущий снимок — сначала POST /pack/current');
    if (isPublish && !built(snapshot)) throw new HttpError(409, 'Снимок ещё не собран — POST /admin/rebuild');
    const j = await jobs.enqueue({
      kind: isPublish ? 'publish' : 'build',
      snapshot,
      parts: isPublish ? [] : (body.parts ?? []),
      pull: !isPublish && !!body.pull,
      publish,
      allowRemovals: !!body.allowRemovals,
      by: who.name,
    });
    console.log(`+ задание ${j.id} (${j.kind}, ${snapshot}, публикация ${publish}) — ${who.name}`);
    return json(res, 202, j);
  }
  if (parts[0] === 'jobs' && req.method === 'GET') {
    await authorize(req, 'admin');
    if (parts.length === 1) return json(res, 200, { ...jobs.busy(), jobs: jobs.list() });
    if (parts.length === 2) {
      const j = await jobs.get(parts[1], Number(url.searchParams.get('from')) || 0);
      return j ? json(res, 200, j) : json(res, 404, { error: 'Нет такого задания' });
    }
  }

  // --- собранные данные (для npm run pack:fetch и деплоя сайта без jar)
  if (parts[0] === 'data' && (req.method === 'GET' || req.method === 'HEAD')) {
    await authorize(req, 'player');
    if (parts.length === 1) {
      const id = url.searchParams.get('snapshot') ?? store.channels().current;
      if (!built(id)) throw new HttpError(404, 'Данные этого снимка ещё не собраны');
      const dir = path.join(dataRoot, id);
      const build = JSON.parse(await fs.promises.readFile(path.join(dir, '.build.json'), 'utf8'));
      const index = JSON.parse(await fs.promises.readFile(path.join(dir, '.index.json'), 'utf8'));
      return json(res, 200, {
        snapshot: id,
        current: id === store.channels().current,
        build,
        files: index.files,
      });
    }
    const rel = parts.slice(2).map(decodeURIComponent);
    if (!built(parts[1]) || rel.some((s) => s.startsWith('.') || s.includes('/') || s.includes('\\')))
      throw new HttpError(404, 'Нет такого файла');
    const file = path.join(dataRoot, parts[1], ...rel);
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, 'Нет такого файла');
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'private, no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    // Ожидаем закрытия файлового потока: GC lease нельзя снять раньше fd, включая обрыв клиента.
    await pipeline(fs.createReadStream(file), res);
    return;
  }

  // Публикация исходника схемы: роль и ревизия проверяются на сервере.
  if (route === 'POST /site/schematics' && parts.length === 2) {
    const who = await authorize(req, 'player');
    let meta;
    try {
      meta = JSON.parse(decodeURIComponent(String(req.headers['x-schematic'] ?? '')));
    } catch {
      throw new HttpError(400, 'X-Schematic — JSON с описанием схемы');
    }
    return json(res, 201, await site.publishSchematic(await readRawBody(req, 10 * 1024 ** 2), meta, who));
  }

  // Отчёты стенда: отдельный контракт для ключа worker; метаданные не ограничены размером HTTP-заголовка.
  if (route === 'POST /stand/reports' && parts.length === 2) {
    const who = await authorize(req, 'worker');
    const bytes = await readRawBody(req, 258 * 1024 ** 2);
    const split = bytes.indexOf(10);
    if (split < 0 || split > 512 * 1024) throw new HttpError(400, 'Нужны JSON-метаданные, перевод строки и ZIP');
    let meta;
    try {
      meta = JSON.parse(bytes.subarray(0, split).toString('utf8'));
    } catch {
      throw new HttpError(400, 'Некорректные метаданные отчёта');
    }
    if (meta?.kind !== 'stand') throw new HttpError(400, 'Нужен отчёт стенда');
    const { report, existed } = await reports.put(bytes.subarray(split + 1), meta, who.name, { admin: true });
    return json(res, existed ? 200 : 201, { id: report.id });
  }

  // --- отчёты tfc report → lib/reports.mjs (dev #360; раньше — Firestore files)
  if (route === 'POST /site/reports' && parts.length === 2) {
    const who = await authorize(req, 'player');
    let meta;
    try {
      meta = JSON.parse(decodeURIComponent(String(req.headers['x-report'] ?? '')));
    } catch {
      throw new HttpError(400, 'X-Report — JSON с описанием отчёта (encodeURIComponent)');
    }
    if (meta?.kind === 'stand' && who.role !== 'admin')
      throw new HttpError(403, 'Отчёты стенда публикует worker через /stand/reports');
    const { report: r, existed } = await reports.put(await readRawBody(req, 66 * 1024 ** 2), meta, who.name, {
      admin: who.role === 'admin',
    });
    if (!existed) console.log(`+ отчёт ${r.id} ${r.report.type} ${r.name} ${r.size} Б — ${who.name}`);
    // chunks — старые tfc печатали число частей Firestore
    return json(res, existed ? 200 : 201, {
      id: r.id,
      name: r.name,
      size: r.size,
      chunks: 1,
      kind: r.report.kind,
      type: r.report.type,
      author: r.author,
      existed,
    });
  }

  // --- отчёты: список и файлы для сайта («Разработка» → «Краш-репорты»/«Логи») и MCP report_get
  if (parts[0] === 'reports') {
    devCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const who = await authorizeDev(req);
    const [, id, sub, more] = parts.map(decodeURIComponent);
    if (!id && req.method === 'GET') {
      const kind = url.searchParams.get('kind');
      return json(res, 200, {
        reports: reports.list(['crash', 'log', 'stand'].includes(kind) ? kind : null),
      });
    }
    if (id && !sub && req.method === 'GET') return json(res, 200, { report: reports.get(id) });
    if (id && !sub && req.method === 'DELETE') {
      const r = reports.remove(id);
      console.log(`− отчёт ${r.id} «${r.name}» — ${who.name}`);
      return json(res, 200, { ok: true, report: r });
    }
    if (id && sub === 'content' && !more && (req.method === 'GET' || req.method === 'HEAD')) {
      const r = reports.get(id);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': r.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`,
        'Content-Security-Policy': 'sandbox',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
        ETag: `"${r.sha256}"`,
      });
      if (req.method === 'HEAD') return res.end();
      return fs
        .createReadStream(reports.path(id))
        .on('error', () => res.destroy())
        .pipe(res);
    }
    throw new HttpError(404, 'Нет такого адреса');
  }

  // --- контент сайта для tfc pull (Firestore — сервисным ключом, с кешем)
  if (parts[0] === 'site' && req.method === 'GET') {
    await authorize(req, 'player');
    const names = url.searchParams.getAll('name');
    if (url.pathname === '/site/datapacks') {
      const current = await store.getCurrent();
      const deployed = deploymentsOf(current);
      const inventory = url.searchParams.get('all') === 'true';
      const result = await site.datapacks(names, {
        all: inventory,
        fresh: url.searchParams.get('fresh') === 'true',
      });
      let snapshotItems = [];
      if (url.searchParams.get('v') === '2') {
        const cards = inventory ? result.items : (await site.datapacks([], { all: true })).items;
        snapshotItems = await snapshotDatapacks(store, site, current, cards);
        const match = (d, n) =>
          [d.id, d.name, d.fileName, d.path?.split('/').at(-1)].some((x) => x?.toLowerCase() === n.toLowerCase());
        if (names.length) snapshotItems = snapshotItems.filter((d) => names.some((n) => match(d, n)));
        result.unknown = (result.unknown ?? []).filter(
          (n) => !snapshotItems.some((d) => match(d, n)) && !deployed.some((d) => match(d, n)),
        );
      }
      // И старому CLI не отдаём подтверждённые пакеты для повторной установки в мир.
      const omitted = result.items.filter((d) => deployed.some((p) => p.id === d.id));
      if (!inventory) result.items = result.items.filter((d) => !deployed.some((p) => p.id === d.id));
      return json(res, 200, {
        ...result,
        snapshotItems,
        deployed,
        omitted: omitted.map((d) => ({ id: d.id, name: d.name })),
        snapshot: current?.id ?? null,
      });
    }
    if (url.pathname === '/site/kubejs') return json(res, 200, await site.kubejs(names));
    if (url.pathname === '/site/schematics') return json(res, 200, await site.schematics());
    // v=2 — новые версии tfc: знают признак manual. Старым такие аддоны не отдаём, иначе поставили бы их всем
    if (url.pathname === '/site/addons')
      return json(
        res,
        200,
        await site.addons({
          manual: url.searchParams.get('v') === '2',
          beta: url.searchParams.get('beta') === '1',
        }),
      );
    if (parts[1] === 'files' && parts.length === 3) {
      const file = await site.filePath(parts[2]);
      const st = await fs.promises.stat(file);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      return fs
        .createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res);
    }
  }

  throw new HttpError(404, 'Нет такого адреса');
}

const server = http.createServer((req, res) => {
  let release;
  let handled = false;
  let closed = false;
  const done = () => {
    if (handled && closed) release?.();
  };
  res.once('finish', () => {
    closed = true;
    done();
  });
  res.once('close', () => {
    closed = true;
    done();
  });
  Promise.resolve()
    .then(() => {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname;
      const sensitive = /^\/(data(?:\/|$)|pack\/current(?:\/|$)|admin\/(rebuild|publish)(?:\/|$))/.test(pathname);
      const probe =
        ['GET', 'HEAD'].includes(req.method) &&
        req.headers['x-generated-probe'] === probeSecret &&
        ['127.0.0.1', '::1'].includes(req.socket.remoteAddress);
      if (sensitive && !probe) release = generated.enter(`http:${req.method}:${pathname}`);
      return handle(req, res);
    })
    .catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (res.headersSent) return res.destroy();
      // Тело недочитано (отказ до приёма файла) — закрываем соединение, чтобы клиент не слал дальше
      if (!req.complete) res.setHeader('Connection', 'close');
      json(res, status, {
        error: status === 500 ? 'Внутренняя ошибка сервера' : e.message,
        ...e.extra,
      });
    })
    .finally(() => {
      handled = true;
      done();
    });
});
server.requestTimeout = 60 * 60_000; // заливка jar на сотни МБ по медленному каналу
server.listen(config.port, config.host, async () => {
  const s = store.stats();
  console.log(
    `Сервер сборки: http://${config.host}:${server.address().port}, данные — ${config.dataDir}, ` +
      `снимков ${s.snapshots}, файлов ${s.blobs}, текущий — ${s.current ?? 'нет'}`,
  );
  console.log(
    `Сборка данных: код — ${legacyBuild ? repoDir : (env.TFC_SCRIPTS_DIR ?? 'не настроен')}; после смены текущего — ` +
      `${autoBuild ? `сборка, публикация ${autoPublish}` : 'ничего (AUTO_BUILD=off)'}`,
  );
  if (!(await keys.list()).some((k) => k.role === 'admin'))
    console.warn(
      'Нет ни одного ключа администратора. Создайте: node cli.mjs key add <имя> --role admin (локально — npm run key -- add host --role admin)',
    );
});

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'])
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log('Остановка: ожидаю завершения очереди заданий', jobs.busy());
    const drained = jobs.drain();
    media.close();
    dev.sessions.close();
    for (const entry of dynamicDevs.values()) {
      entry.dev.sessions.close();
      entry.dev.close();
    }
    registryDb?.close();
    const closed = new Promise((resolve) => server.close(resolve));
    await drained;
    console.log('Все задания завершены; останавливаю сервер');
    await closed;
    process.exit(0);
  });
