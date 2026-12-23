// GH-only entry point: fork this file with IPC; it never creates a receipt response.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compositionRequested } from './task-authority-composition.mjs';
if (!compositionRequested() || process.argv.length !== 2) throw Error('Нужен закрытый GH root IPC fixture');
const child = fork(fileURLToPath(new URL('./ordinary-launch.test.mjs', import.meta.url)), [], {
  env: {
    PATH: process.env.PATH,
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    OCW_AUTHORITY_COMPOSITION: 'disposable-v1',
    OCW_AUTHORITY_FIXTURE_CONTROLLER_KEY_FILE: process.env.OCW_AUTHORITY_FIXTURE_CONTROLLER_KEY_FILE,
    ...(process.env.OCW_AUTHORITY_FIXTURE_CLOSURE_KIND !== undefined
      ? { OCW_AUTHORITY_FIXTURE_CLOSURE_KIND: process.env.OCW_AUTHORITY_FIXTURE_CLOSURE_KIND }
      : {}),
  },
  execArgv: [],
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
let stopping = false,
  closedParent = false;
function terminate() {
  if (child.connected)
    child.send({ protocol: 'task-authority-composition/v1', id: 'fixture-timeout', command: 'shutdown' });
  const force = setTimeout(() => child.kill('SIGKILL'), 10000);
  child.once('exit', () => clearTimeout(force));
}
const limit = setTimeout(terminate, 660000);
const startup = setTimeout(terminate, 60000);
child.on('message', (body) => {
  if (body?.protocol !== 'task-authority-composition/v1') return child.kill();
  if (body.type === 'ready') clearTimeout(startup);
  if (body.type === 'stopping') stopping = true;
  if (process.connected) process.send(body);
});
process.on('message', (body) => {
  if (child.connected) child.send(body);
});
process.once('disconnect', () => {
  closedParent = true;
  terminate();
});
let bytes = 0;
for (const stream of [child.stdout, child.stderr])
  stream.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > 65536) child.kill();
  });
child.once('exit', (code) => {
  clearTimeout(limit);
  clearTimeout(startup);
  if (closedParent || !process.connected) return process.exit(1);
  process.send({ protocol: 'task-authority-composition/v1', type: 'closed', clean: stopping && code === 0 }, () =>
    process.exit(stopping && code === 0 ? 0 : 1),
  );
});
