import { HttpError } from './util.mjs';
import { boundedBytes, digest } from './task-artifact-transfer.mjs';

export function tfcArtifactContent(base, token, workspace, project) {
  const url = new URL(base);
  if (
    url.origin !== base ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('Для вложений нужен HTTPS origin Pack или loopback');
  const pending = new Map();
  function taskId(ref) {
    const id = Number(ref.split(':').at(-1));
    if (!Number.isSafeInteger(id) || id < 1 || ref !== 'tfc:' + workspace + '/' + project + ':' + id)
      throw new HttpError(400, 'Неверная ссылка TFC');
    return id;
  }
  async function request(path, read, body, headers) {
    try {
      const response = await fetch(base + '/dev/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, ...headers },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpError(
          [400, 403, 404, 409, 413, 415].includes(response.status) ? response.status : 503,
          'Хранилище отклонило передачу',
        );
      }
      return await read(response);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'Не удалось подтвердить передачу вложения');
    }
  }
  return {
    async put(ref, { name, sha256, bytes }) {
      const id = taskId(ref);
      const key = JSON.stringify([id, name, sha256]);
      if (pending.has(key)) return { ...(await pending.get(key)), existed: true };
      const write = request(
        'tasks/' + id + '/files',
        async (response) => {
          const { file, existed } = await response.json();
          if (
            response.status !== (existed === true ? 200 : 201) ||
            typeof existed !== 'boolean' ||
            file?.task !== id ||
            file.name !== name ||
            file.sha256 !== sha256 ||
            file.size !== bytes.length ||
            !/^[a-zA-Z0-9]{20}$/.test(file.id)
          )
            throw new HttpError(502, 'Квитанция не совпадает с вложением');
          // Pack может повторно использовать существующие байты без проверки их содержимого.
          await request('files/' + file.id + '/content', async (stored) => {
            const verified = await boundedBytes(stored.body, file.size, bytes.length);
            if (digest(verified) !== sha256) throw new HttpError(502, 'Хранилище не подтвердило содержимое');
          });
          return {
            existed,
            artifact: {
              file_id: file.id,
              name,
              sha256,
              size: file.size,
              mime: file.type,
              author: file.author,
              uploadedAt: file.createdAt,
            },
          };
        },
        bytes,
        {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(name),
          'X-File-Sha256': sha256,
        },
      );
      pending.set(key, write);
      try {
        return await write;
      } finally {
        pending.delete(key);
      }
    },
    async get(ref, fileId, max) {
      const id = taskId(ref);
      if (!/^[a-zA-Z0-9]{20}$/.test(fileId)) throw new HttpError(400, 'Неверный номер файла');
      const path = 'files/' + fileId;
      const { file } = await request(path, (r) => r.json());
      if (file?.task !== id || file.id !== fileId) throw new HttpError(404, 'Вложения у задачи нет');
      if (file.size > max) throw new HttpError(413, 'Слишком большое вложение');
      return request(path + '/content', async (response) => {
        const bytes = await boundedBytes(response.body, file.size, max);
        if (digest(bytes) !== file.sha256) throw new HttpError(502, 'Повреждённое вложение');
        return { bytes, sha256: file.sha256 };
      });
    },
  };
}
