import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from './util.mjs';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function boundedBytes(stream, size, max) {
  if (!Number.isSafeInteger(size) || size < 1) throw new HttpError(400, 'Нужен размер файла');
  if (size > max) throw new HttpError(413, 'Превышен размер файла');
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > size) throw new HttpError(409, 'Лишние байты вложения');
    chunks.push(chunk);
  }
  if (total !== size) throw new HttpError(409, 'Неполное вложение');
  return Buffer.concat(chunks, total);
}

export function artifactTransfer(store, hash, limit) {
  const max = Math.min(limit, 8 * 1024 ** 2);
  if (hash !== undefined && !/^[a-f0-9]{64}$/.test(hash)) throw Error('Неверный хеш ключа передачи вложений');
  const expected = hash && Buffer.from(hash, 'hex');
  if (expected && (!store.artifactContent || !Number.isSafeInteger(max) || max < 1))
    throw Error('Нужны адаптер передачи файлов и лимит');
  let active = 0;
  return async function transfer(req, res, parts) {
    if (!expected || !store.artifactContent) throw new HttpError(404, 'Передача вложений отключена');
    const headers = req.headersDistinct['x-ocw-artifact'];
    const token = /^Bearer (ocwa_[A-Za-z0-9_-]{43})$/.exec(headers?.[0])?.[1];
    if (
      !token ||
      headers.length !== 1 ||
      'authorization' in req.headers ||
      'x-firebase-appcheck' in req.headers ||
      !timingSafeEqual(expected, Buffer.from(digest(token), 'hex'))
    )
      throw new HttpError(403, 'Нужен отдельный ключ передачи вложений');
    const upload = parts.length === 4;
    if (
      req.url !== '/' + parts.join('/') ||
      parts[2] !== 'artifacts' ||
      parts.at(-1) !== 'content' ||
      (!upload && parts.length !== 5)
    )
      throw new HttpError(404, 'Неверный адрес вложения');
    if (req.method !== (upload ? 'POST' : 'GET')) throw new HttpError(405, 'Неверный метод');
    let ref;
    try {
      ref = decodeURIComponent(parts[1]);
    } catch {
      throw new HttpError(400, 'Неверная ссылка задачи');
    }
    if (encodeURIComponent(ref) !== parts[1]) throw new HttpError(400, 'Нужна точная ссылка задачи');
    if (active >= 4) throw new HttpError(429, 'Слишком много передач');
    active++;
    try {
      res.setHeader('Task-Service-Version', 'v1');
      res.setHeader('Cache-Control', 'no-store');
      if (upload) {
        const sha256 = req.headers['x-file-sha256'];
        let name;
        try {
          name = decodeURIComponent(req.headers['x-file-name'] ?? '');
        } catch {
          throw new HttpError(400, 'Неверное имя');
        }
        if (
          !name ||
          name !== name.trim() ||
          name.length > 200 ||
          /[/\\\p{Cc}]/u.test(name) ||
          req.headersDistinct['x-file-name']?.length !== 1 ||
          !/^[a-f0-9]{64}$/.test(sha256) ||
          req.headers['content-encoding']
        )
          throw new HttpError(400, 'Нужны имя и SHA-256 файла');
        if (!req.headers['content-length']) throw new HttpError(411, 'Нужен Content-Length');
        const bytes = await boundedBytes(req, Number(req.headers['content-length']), max);
        if (digest(bytes) !== sha256) throw new HttpError(409, 'Не совпадает SHA-256');
        const result = await store.artifactContent.put(ref, { name, sha256, bytes });
        res.writeHead(result.existed ? 200 : 201, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ id: ref, ...result }));
      } else {
        const { bytes, sha256 } = await store.artifactContent.get(ref, parts[3], max);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': bytes.length,
          'X-File-Sha256': sha256,
        });
        res.end(bytes);
      }
    } finally {
      active--;
    }
  };
}
