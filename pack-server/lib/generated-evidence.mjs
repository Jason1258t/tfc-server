import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export const BUILD_ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const json = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
export async function syncDir(dir) {
  const fd = await fs.open(dir, 'r');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
export async function durableJson(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = await fs.open(tmp, 'wx', 0o600);
  try {
    await fd.writeFile(JSON.stringify(value));
    await fd.sync();
  } finally {
    await fd.close();
  }
  await fs.rename(tmp, file);
  await syncDir(path.dirname(file));
}
export async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
const identity = (st) => ({
  dev: st.dev,
  ino: st.ino,
  mode: st.mode,
  size: st.size,
  blocks: st.blocks,
  mtimeMs: st.mtimeMs,
});
export async function inspectGeneratedTree(root, device) {
  const top = await fs.lstat(root);
  if (!top.isDirectory() || top.isSymbolicLink() || top.dev !== device)
    throw Error('Неверный generated namespace или FS');
  const files = [];
  const directories = [];
  let allocatedBytes = 0;
  async function walk(dir, prefix) {
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== device) throw Error('Недопустимый каталог или FS');
    directories.push({ path: prefix, dev: st.dev, ino: st.ino });
    allocatedBytes += st.blocks * 512;
    for (const name of (await fs.readdir(dir)).sort()) {
      if (name.includes('\\') || /[\x00-\x1f]/.test(name)) throw Error('Недопустимое имя файла');
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const before = await fs.lstat(full);
      if (before.isSymbolicLink() || before.dev !== device) throw Error('Ссылка или другая FS');
      if (before.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (!before.isFile() || before.nlink !== 1) throw Error('Необычный файл или hardlink');
      const sha256 = await fileHash(full);
      const after = await fs.lstat(full);
      if (digest(identity(before)) !== digest(identity(after))) throw Error('Файл изменился при проверке');
      files.push({ path: rel, ...identity(after), sha256 });
      allocatedBytes += after.blocks * 512;
    }
  }
  await walk(root, '');
  return { directories, files, allocatedBytes };
}
export async function writeGeneratedReceipt(dataDir, job) {
  if (!BUILD_ID.test(job.snapshot) || job.kind !== 'build' || job.result?.build?.job !== job.id)
    throw Error('Нет точного результата сборки');
  const namespace = path.join(dataDir, 'data');
  const tree = await inspectGeneratedTree(path.join(namespace, job.snapshot), (await fs.lstat(namespace)).dev);
  const receipt = { version: 1, owner: 'pack-generated', snapshot: job.snapshot, job: job.id, tree };
  await durableJson(path.join(dataDir, 'jobs', `${job.id}.generated.json`), {
    ...receipt,
    sha256: digest(receipt),
  });
}
export function verifyEnvelope(value) {
  const { sha256, ...body } = value;
  if (sha256 !== digest(body)) throw Error('Хеш манифеста/receipt не совпадает');
  return body;
}
