import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { git, run } from './process.mjs';

export async function verifyRecovery(project, recovery) {
  if (!fs.existsSync(recovery.worktree)) throw new Error('Сохранённый worktree отсутствует; продолжение невозможно');
  const real = fs.realpathSync(recovery.worktree);
  const listed = (await git(project.repo, 'worktree', 'list', '--porcelain')).stdout.split('\n');
  if (
    !listed.some(
      (line) => line.startsWith('worktree ') && fs.existsSync(line.slice(9)) && fs.realpathSync(line.slice(9)) === real,
    )
  )
    throw new Error('Сохранённый worktree не зарегистрирован в проекте');
  if ((await git(real, 'branch', '--show-current')).stdout.trim() !== recovery.branch)
    throw new Error('Ветка сохранённого worktree изменилась');
  if (!/^ses_[A-Za-z0-9]+$/.test(recovery.sessionId) || !/^[a-f0-9]{40,64}$/.test(recovery.base))
    throw new Error('Некорректная сессия или исходный коммит продолжения');
  await git(real, 'cat-file', '-e', `${recovery.base}^{commit}`);
  await git(real, 'merge-base', '--is-ancestor', recovery.base, 'HEAD');
}

export async function confirmSession(config, recovery, env = process.env) {
  const { stdout } = await run(
    config.opencode,
    ['session', 'list', '--standalone', '--format', 'json', '--max-count', '1000'],
    {
      cwd: recovery.worktree,
      timeout: 20000,
      env: {
        ...env,
        HOME: config.agentHome,
        XDG_CONFIG_HOME: path.join(config.agentHome, '.config'),
        XDG_DATA_HOME: path.join(config.agentHome, '.local/share'),
      },
    },
  );
  const session = JSON.parse(stdout).find((s) => s.id === recovery.sessionId);
  if (!session) throw new Error('Сохранённая сессия OpenCode не найдена в проекте');
  if (fs.realpathSync(session.directory) !== fs.realpathSync(recovery.worktree))
    throw new Error('Сессия OpenCode принадлежит другому worktree');
}

export async function recoverAttempt(project, attempt, config) {
  if (!attempt) throw new Error('Нет предыдущей попытки для продолжения');
  let sessionId = attempt.recovery?.sessionId;
  try {
    const progress = JSON.parse(fs.readFileSync(path.join(attempt.dir, 'progress.json'), 'utf8'));
    if (typeof progress.sessionId === 'string' && /^ses_[A-Za-z0-9]+$/.test(progress.sessionId))
      sessionId = progress.sessionId;
  } catch {
    /* Старые попытки могли не сохранить progress.json. */
  }
  if (fs.existsSync(path.join(attempt.dir, 'output.log'))) {
    const lines = readline.createInterface({
      input: fs.createReadStream(path.join(attempt.dir, 'output.log')),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      try {
        const event = JSON.parse(line);
        sessionId = event.sessionID ?? event.sessionId ?? event.session?.id ?? sessionId;
      } catch {
        /* Служебные строки журнала не являются событиями OpenCode. */
      }
    }
  }
  if (!sessionId) throw new Error('В журнале нет сессии OpenCode; используйте обычный retry');
  const recovery = {
    sessionId,
    worktree: attempt.worktree,
    branch: attempt.branch,
    base: attempt.recovery?.base ?? fs.readFileSync(path.join(attempt.dir, 'base.txt'), 'utf8').trim(),
    from: attempt.number,
  };
  await verifyRecovery(project, recovery);
  await confirmSession(config, recovery);
  return recovery;
}
