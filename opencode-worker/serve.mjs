#!/usr/bin/env node
import { loadConfig, readEnvironment } from './config.mjs';
import { Worker } from './worker.mjs';
import { createApi } from './api.mjs';
import { createTrackerClient } from './tracker.mjs';

process.umask(0o077);
const config = loadConfig(process.argv[2]);
if (config.pullProject && !config.projects[config.pullProject]) throw new Error('Неизвестный pullProject');
// Очередь задач живёт в dev-трекере; без worker.env (TFC_PACK_URL/TFC_PACK_TOKEN) — только локальная очередь
let tracker = null;
try {
  const env = readEnvironment(config.environmentFile);
  tracker = createTrackerClient({
    url: env.TFC_PACK_URL,
    token: env.TFC_PACK_TOKEN,
    agentName: config.agentName,
    siteUrl: config.trackerSiteUrl,
  });
} catch {
  console.error(`Нет файла окружения ${config.environmentFile}: очередь без трекера`);
}
const worker = new Worker(config, undefined, undefined, tracker);
worker.store.lock();
const server = createApi(worker);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(config.port, config.host, resolve);
});
let timer;
async function cycle() {
  try {
    await worker.tick();
  } catch (e) {
    worker.error = e.message;
    console.error(`Ошибка цикла worker: ${e.message}`);
  }
  if (!worker.stopping) timer = setTimeout(cycle, config.pollMs);
}
await cycle();
// Очередь трекера сверяется своим циклом: он медленный (сеть), тик ресурсов — быстрый и локальный
let trackerTimer;
function trackerCycle() {
  worker
    .syncTracker()
    .catch((e) => {
      worker.error = e.message;
      console.error(`Ошибка сверки очереди: ${e.message}`);
    })
    .finally(() => {
      if (!worker.stopping) trackerTimer = setTimeout(trackerCycle, config.trackerPollMs);
    });
}
trackerCycle();
// Живой снимок воркера для сайта — своим циклом: он сетевой, тик ресурсов — быстрый и локальный
let snapshotTimer;
function snapshotCycle() {
  worker
    .publishSnapshot()
    .catch((e) => console.error(`Ошибка публикации снимка: ${e.message}`))
    .finally(() => {
      if (!worker.stopping) snapshotTimer = setTimeout(snapshotCycle, config.snapshotPollMs);
    });
}
snapshotCycle();
console.log(`OpenCode Worker: http://${config.host}:${config.port}${tracker ? ', трекер подключён' : ''}`);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  worker.stopping = true;
  clearTimeout(timer);
  clearTimeout(trackerTimer);
  clearTimeout(snapshotTimer);
  server.close();
  server.closeIdleConnections();
  await worker.shutdown();
}
process.on('SIGTERM', () =>
  shutdown().catch(() => {
    process.exitCode = 1;
  }),
);
process.on('SIGINT', () =>
  shutdown().catch(() => {
    process.exitCode = 1;
  }),
);
