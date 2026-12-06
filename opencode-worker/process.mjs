import { spawn } from 'node:child_process';

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { timeout = 0, allowFailure, ...spawnOptions } = options;
    // У каждой команды своя группа: таймаут снимает также clone/ssh/index-pack и унаследованные ими pipes.
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...spawnOptions,
      detached: grouped,
    });
    let timedOut = false,
      killed = false,
      closed = null,
      escalation;
    const stop = (signal) => {
      try {
        if (grouped) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (e) {
        if (e.code !== 'ESRCH') reject(e);
      }
    };
    const finish = () => {
      if (!closed || (timedOut && !killed)) return;
      const { code, signal } = closed;
      if ((!timedOut && code === 0) || allowFailure)
        resolve({ stdout, stderr, code, signal, ...(timedOut ? { timedOut: true } : {}) });
      else
        reject(
          new Error(
            `${command}: ${timedOut ? `таймаут ${timeout} мс` : (signal ?? code)}: ${stderr.trim().slice(-1000)}`,
          ),
        );
    };
    const timer =
      timeout && child.pid
        ? setTimeout(() => {
            timedOut = true;
            stop('SIGTERM');
            escalation = setTimeout(() => {
              stop('SIGKILL');
              killed = true;
              finish();
            }, 1000);
          }, timeout)
        : null;
    let stdout = '',
      stderr = '';
    child.stdout?.on('data', (d) => {
      stdout = (stdout + d).slice(-2000000);
    });
    child.stderr?.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      closed = { code, signal };
      finish();
    });
  });
}
export const git = (repo, ...args) => run('git', ['-C', repo, ...args], { timeout: 120000 });
