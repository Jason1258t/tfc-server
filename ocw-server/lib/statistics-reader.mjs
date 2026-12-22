import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createFrameDecoder } from './ws-frame.mjs';

const { workerId, workerEpoch, file } = workerData;
const limit = 8 * 1024 * 1024;
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x);
const object = (x) => x && typeof x === 'object' && !Array.isArray(x);
const db = new DatabaseSync(file);
db.exec(`pragma busy_timeout=4000; create table if not exists sample(id integer primary key check(id=1), body blob not null);
create table if not exists streams(epoch integer, stream text primary key);`);
const decoder = createFrameDecoder(limit + 65536);
let seq = 0,
  streamId,
  lastId;
function save(frame) {
  if (!frame.isText || !frame.fin || frame.payload.length > limit) throw Error('Неверный кадр статистики');
  const e = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.payload));
  const p = e?.payload;
  if (
    e?.schemaVersion !== 1 ||
    e.type !== 'statistics' ||
    e.workerId !== workerId ||
    e.workerEpoch !== workerEpoch ||
    !uuid(e.streamId) ||
    !uuid(e.eventId) ||
    e.eventId === lastId ||
    e.seq !== seq + 1 ||
    (seq && e.streamId !== streamId) ||
    !Number.isSafeInteger(e.occurredAt) ||
    e.occurredAt < 1 ||
    !object(p) ||
    !Array.isArray(p.stats) ||
    !object(p.passiveStats) ||
    !object(p.qualityCases) ||
    Object.keys(p).length !== 3
  )
    throw Error('Неверная статистика');
  streamId = e.streamId;
  lastId = e.eventId;
  seq = e.seq;
  const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
  const body = encode({ workerEpoch, cursor: { streamId, seq, eventId: lastId }, occurredAt: e.occurredAt, ...p });
  const legacy = encode({ stats: p.stats });
  db.exec('begin immediate');
  try {
    if (seq === 1) {
      db.prepare('delete from streams where epoch < ?').run(workerEpoch);
      db.prepare('insert into streams values(?,?)').run(workerEpoch, streamId);
    }
    db.prepare('insert or replace into sample values(1,?)').run(body);
    db.exec('commit');
  } catch (error) {
    db.exec('rollback');
    throw error;
  }
  parentPort.postMessage({ body, legacy, seq }, [body.buffer, legacy.buffer]);
}
parentPort.on('message', (chunk) => {
  const frames = decoder.feed(chunk);
  let data;
  for (const f of frames) {
    if (f._error || !f.masked) throw Error('Неверный кадр');
    if (f.isPing || f.isPong || f.isClose) parentPort.postMessage({ frame: f });
    else if (data) throw Error('Превышено окно статистики');
    else data = f;
  }
  if (data) save(data);
  else parentPort.postMessage({ ready: true });
});
