import { spawn } from 'node:child_process';

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '',
      stderr = '';
    child.stdout?.on('data', (d) => {
      stdout = (stdout + d).slice(-2000000);
    });
    child.stderr?.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0 || options.allowFailure) resolve({ stdout, stderr, code, signal });
      else reject(new Error(`${command}: ${signal ?? code}: ${stderr.trim().slice(-1000)}`));
    });
  });
}
export const git = (repo, ...args) => run('git', ['-C', repo, ...args], { timeout: 120000 });
