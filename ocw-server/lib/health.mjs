/**
 * Health/readiness OCW сервера.
 * GET /health — жив ли сервер (без ключа).
 * GET /ready — готов ли принимать запросы (хранилище открыто, ключи загружены).
 */
import { openStore } from './store.mjs';

let store = null;
let ready = false;

export function health() {
  return { ok: true, service: 'ocw-server', ready };
}

export async function readiness() {
  try {
    if (!store) store = await openStore(process.env.OCW_DATA_DIR ?? process.env.DATA_DIR ?? './data');
    const stats = await store.stats();
    ready = true;
    return { ok: true, service: 'ocw-server', ready, store: stats };
  } catch (e) {
    ready = false;
    return { ok: false, service: 'ocw-server', ready, error: e.message };
  }
}

export function setStore(s) {
  store = s;
  ready = true;
}
