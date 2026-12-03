#!/usr/bin/env node
import { loadConfig, readEnvironment } from './config.mjs';
import { Worker } from './worker.mjs';
import { createApi } from './api.mjs';
import { applyProxyEnv } from './model.mjs';

process.umask(0o077);
const config = loadConfig(process.argv[2]);
// Прокси из worker.env нужен до первого запроса worker: каталог NVIDIA иначе недоступен.
try {
  applyProxyEnv(readEnvironment(config.environmentFile));
} catch {
  applyProxyEnv({});
}
const worker = new Worker(config);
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
console.log(`OpenCode Worker: http://${config.host}:${config.port}`);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  worker.stopping = true;
  clearTimeout(timer);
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
