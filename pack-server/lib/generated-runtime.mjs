import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Общий для всех экземпляров сервера lock. После аварии снимается только владельцем в root окне,
// после проверки отсутствия старого сервера и worker-процессов; PID сам по себе этого не доказывает.
export function lockGeneratedRuntime(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.lstatSync(dataDir).isSymbolicLink()) throw Error('DATA_DIR не должен быть symlink');
  const lock = path.join(dataDir, '.generated-runtime-lock');
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (e) {
    throw new Error(`Generated runtime уже занят или требует восстановления: ${lock}`, { cause: e });
  }
  const token = randomUUID();
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
  const release = () => {
    try {
      if (JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token === token)
        fs.rmSync(lock, { recursive: true });
    } catch {
      /* Не удаляем чужой/неизвестный lock. */
    }
  };
  process.once('exit', (code) => {
    if (code === 0) release();
  });
  return release;
}
