import fs from 'node:fs';

export function admissionHeaders(filename, base, packToken) {
  return serviceHeaders(filename, base, packToken, /^tfca_[A-Za-z0-9_-]{43}$/, 'X-TFC-Task-Admission');
}

export function pairedHeaders(filename, base, packToken) {
  return serviceHeaders(filename, base, packToken, /^tfcp_[A-Za-z0-9_-]{43}$/, 'X-TFC-Paired-Authority');
}

export function authorityHeaders(filename, base, packToken) {
  return serviceHeaders(filename, base, packToken, /^tfcu_[A-Za-z0-9_-]{43}$/, 'X-TFC-Task-Authority');
}

export function queueHeaders(filename, base, packToken) {
  return serviceHeaders(filename, base, packToken, /^tfcq_[A-Za-z0-9_-]{43}$/, 'X-TFC-Panel-Queue');
}

function serviceHeaders(filename, base, packToken, pattern, header) {
  if (filename === undefined) return null;
  const url = new URL(base);
  if (
    url.origin !== base ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('Для допуска TaskService нужен HTTPS origin Pack или loopback');
  const token = readServiceFile(filename).trimEnd();
  if (!pattern.test(token) || token === packToken) throw Error('Неверный ключ допуска TaskService');
  return { [header]: 'Bearer ' + token, 'Content-Type': 'application/json' };
}

export function readServiceFile(filename, maxBytes = 64) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > maxBytes
    )
      throw Error('Небезопасный файл ключа допуска');
    const buf = Buffer.alloc(maxBytes + 1);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes > maxBytes) throw Error('Размер файла ключа допуска');
    return buf.toString('utf8', 0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}
