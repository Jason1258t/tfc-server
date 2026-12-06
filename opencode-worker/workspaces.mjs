import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, run } from './process.mjs';

/** Не скачиваем историю tools заново для каждой задачи; клон остаётся независимым от основной копии. */
export async function prepareTools(repo, worktree = repo) {
  const args = ['-C', worktree, 'submodule', 'update', '--init'];
  const reference = path.join(repo, 'tools');
  if (worktree !== repo && fs.existsSync(path.join(reference, '.git')))
    args.push('--reference', reference, '--dissociate');
  args.push('--', 'tools');
  await run('git', args, { timeout: 600000 });
}

/** Зависимости основной копии соответствуют lock-файлу после fetch/merge. */
export async function prepareMain(repo, env) {
  if (!fs.existsSync(path.join(repo, 'package-lock.json'))) return;
  await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: repo, env, timeout: 600000 });
  if ((await git(repo, 'status', '--porcelain')).stdout.trim())
    throw new Error('npm ci оставил изменения в основной копии — запуск остановлен');
}

/** Общая с MCP подготовка TFC worktree, в том числе при продолжении старой попытки. */
export async function prepareWorkspaces(repo, worktree) {
  const helper = path.join(repo, 'scripts', 'worktree-workspaces.mjs');
  if (!fs.existsSync(helper)) return ''; // Другие проекты используют собственные правила зависимостей.
  const { linkWorkspaces } = await import(pathToFileURL(helper).href);
  return linkWorkspaces(worktree);
}
