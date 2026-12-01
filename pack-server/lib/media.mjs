/** Файлы сайта на сервере сборки. Тот же HTTP-контракт, что у общего клиентского FileAccess. */
import fs from 'node:fs';
import { openStorage, ID_RE } from './media-storage.mjs';
import { FILE_TYPES } from './dev-files.mjs';
import { HttpError, SHA256_RE } from './util.mjs';

const RESERVED = new Set(['id', 'name', 'size', 'type', 'createdAt', 'sha256', 'chunks', 'complete', 'uid']);
const EXTENSIONS = new Set(FILE_TYPES);
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function decode(value) {
  try {
    return decodeURIComponent(String(value ?? ''));
  } catch {
    throw new HttpError(400, 'Не удалось прочитать заголовок файла');
  }
}

export async function openMedia(dataDir, { maxFile, maxTotal, minFree }) {
  const storage = await openStorage(dataDir);
  // Квота и публикация метаданных проверяются последовательно, включая параллельные загрузки.
  let writes = Promise.resolve();
  function put(stream, meta) {
    const next = writes.then(() => storage.put(stream, { ...meta, maxSize: maxFile, maxTotal, minFree }));
    writes = next.catch(() => {});
    return next;
  }
  const clients = new Set();
  storage.onChange((event, data) => {
    for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  });
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  function fields(req) {
    let meta;
    try {
      meta = JSON.parse(decode(req.headers['x-file-meta'] ?? '%7B%7D'));
    } catch {
      throw new HttpError(400, 'X-File-Meta — объект JSON в encodeURIComponent');
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || Object.keys(meta).length > 20)
      throw new HttpError(400, 'X-File-Meta — объект не более 20 полей');
    for (const [key, value] of Object.entries(meta)) {
      if (
        RESERVED.has(key) ||
        !/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(key) ||
        !(
          value === null ||
          typeof value === 'boolean' ||
          Number.isFinite(value) ||
          (typeof value === 'string' && value.length <= 500)
        )
      )
        throw new HttpError(400, `Недопустимое поле метаданных «${key}»`);
    }
    if (typeof meta.author !== 'string' || meta.author.trim().length < 2 || meta.author.length > 24)
      throw new HttpError(400, 'Нужен ник автора (2–24 символа)');
    if (meta.taskId != null && typeof meta.taskId !== 'string') throw new HttpError(400, 'taskId — строка или null');
    const name = decode(req.headers['x-file-name']).split(/[/\\]/).pop().trim();
    // oxlint-disable-next-line no-control-regex -- в имени не бывает управляющих символов
    if (!name || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) throw new HttpError(400, 'Неверное имя файла');
    if (!EXTENSIONS.has(name.split('.').pop().toLowerCase()) && !/\.log\.\d+$/i.test(name))
      throw new HttpError(415, 'Такой тип файла не принимается');
    const type = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    return { ...meta, name, type: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type) ? type : 'application/octet-stream' };
  }

  /** Авторизация и CORS выполняются сервером до входа сюда. */
  async function route(req, res, parts) {
    const [, id, sub] = parts;
    if (parts.length > 3) throw new HttpError(404, 'Нет такого адреса файла');
    if (!id && req.method === 'GET') return json(res, 200, storage.list());
    if (!id && req.method === 'POST') {
      const meta = fields(req);
      const sha256 = req.headers['x-file-sha256'];
      if (!SHA256_RE.test(sha256 ?? '')) throw new HttpError(400, 'Нужен SHA256 содержимого');
      const len = Number(req.headers['content-length']);
      if (Number.isFinite(len) && len > maxFile) throw new HttpError(413, 'Файл больше допустимого размера');
      const file = await put(req, { ...meta, sha256 });
      return json(res, 201, file);
    }
    if (id === 'events' && !sub && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(storage.list())}\n\n`);
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    if (!ID_RE.test(id ?? '')) throw new HttpError(404, 'Нет такого файла');
    const file = storage.get(id);
    if (!file) throw new HttpError(404, 'Нет такого файла');
    if (!sub && req.method === 'GET') return json(res, 200, file);
    if (!sub && req.method === 'DELETE') {
      await storage.remove(id);
      return json(res, 200, { ok: true });
    }
    if (sub === 'content' && ['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(200, {
        'Content-Type': /^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(file.type)
          ? file.type
          : 'application/octet-stream',
        'Content-Length': file.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'Content-Security-Policy': 'sandbox',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
        ETag: `"${file.sha256}"`,
      });
      if (req.method === 'HEAD') return res.end();
      return fs
        .createReadStream(storage.contentPath(id))
        .on('error', () => res.destroy())
        .pipe(res);
    }
    throw new HttpError(404, 'Нет такого адреса файла');
  }
  return {
    ...storage,
    put,
    route,
    close() {
      clearInterval(heartbeat);
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}
