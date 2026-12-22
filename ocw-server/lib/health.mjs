/**
 * Health/readiness OCW сервера.
 * GET /health — жив ли сервер (без ключа).
 * GET /ready — готов ли принимать запросы (хранилище открыто, ключи загружены).
 */
import { openStore } from './store.mjs';

let store = null;
let taskStore = null;
let ready = false;

export function health() {
  return { ok: true, service: 'ocw-server', ready };
}

export async function readiness() {
  try {
    if (!store) store = await openStore(process.env.OCW_DATA_DIR ?? process.env.DATA_DIR ?? './data');
    const stats = store.stats();
    const taskStats = taskStore ? await taskStore.stats() : null;
    ready = true;
    return { ok: true, service: 'ocw-server', ready, store: stats, taskStore: taskStats };
  } catch (e) {
    ready = false;
    return { ok: false, service: 'ocw-server', ready, error: e.message };
  }
}

export function setStore(s) {
  store = s;
  ready = true;
}

export function setTaskStore(ts) {
  taskStore = ts;
}
