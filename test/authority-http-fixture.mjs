import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

export async function bootAuthorityFixture(dir, file, proxyBase) {
  return bootPrivateFixture('../pack-server/server.mjs', {
    HOST: '127.0.0.1',
    PORT: '0',
    DATA_DIR: dir,
    REPO_DIR: dir,
    REPO_MANAGED: '0',
    AUTO_BUILD: 'off',
    ...(file ? { TASK_AUTHORITY_HTTP_FILE: file } : {}),
    ...(proxyBase ? { OCW_PROXY_BASE: proxyBase } : {}),
  });
}
export async function bootPairedProfileFixture(dir, file, authorityFile, peer, peerAuthorityFile) {
  return bootPrivateFixture('../pack-server/server.mjs', {
    HOST: '127.0.0.1',
    PORT: '0',
    DATA_DIR: dir,
    REPO_DIR: dir,
    REPO_MANAGED: '0',
    AUTO_BUILD: 'off',
    TASK_PAIRED_PROFILE_FILE: file,
    ...(peer && { TASK_PAIRED_PEER_FILE: peer }),
    ...(peerAuthorityFile && { TASK_AUTHORITY_PEER_HTTP_FILE: peerAuthorityFile }),
    TASK_AUTHORITY_HTTP_FILE: authorityFile,
  });
}
export async function bootTaskAuthorityFixture(dir, file, packBase, tokenFile, adapter = 'tfc', extra = {}) {
  return bootPrivateFixture('../ocw-server/server.mjs', {
    OCW_HOST: '127.0.0.1',
    OCW_PORT: '0',
    OCW_DATA_DIR: dir,
    OCW_TASKS_ADAPTER: adapter,
    OCW_PACK_BASE: packBase,
    OCW_PACK_TOKEN: 'fixture-unused-ordinary',
    ...(file ? { OCW_TASK_AUTHORITY_HTTP_FILE: file } : {}),
    ...(tokenFile ? { OCW_PACK_AUTHORITY_TOKEN_FILE: tokenFile } : {}),
    ...extra,
  });
}
async function bootPrivateFixture(script, env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.kill();
      try {
        await done;
      } finally {
        clearTimeout(force);
      }
    }
  };
  let log = '';
  const startup = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      log += chunk;
      if (log.length > 65536) throw Error('Превышен размер журнала изолированного Pack');
      const origin = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (origin) {
        child.stdout.resume();
        return { origin, stop };
      }
    }
    throw Error('Изолированный Pack не запустился');
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(startup);
  }
}
