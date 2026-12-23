import fs from 'node:fs';

export function readPrivateJson(filename,{maxBytes=4096}={}) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>16384)throw Error('Размер приватного файла');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let c;
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > maxBytes
    )
      throw Error('Небезопасный файл допуска TaskService');
    const buf = Buffer.alloc(maxBytes+1);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes > maxBytes) throw Error('Размер файла допуска TaskService');
    try {
      c = JSON.parse(buf.toString('utf8', 0, bytes));
    } catch {
      throw Error('Неверный файл допуска TaskService');
    }
  } finally {
    fs.closeSync(fd);
  }
  return c;
}
