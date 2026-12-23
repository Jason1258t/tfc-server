import fs from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash, randomBytes, createPrivateKey, createPublicKey } from 'node:crypto';
import { bootAuthorityFixture, bootTaskAuthorityFixture } from './authority-http-fixture.mjs';

export const COMPOSITION_CASE = 'Две роли v3 — независимые подписи, однократный запуск, завершение после рестарта';
export function compositionRequested() {
  if (process.env.OCW_AUTHORITY_COMPOSITION === undefined) return false;
  if (
    process.env.OCW_AUTHORITY_COMPOSITION !== 'disposable-v1' ||
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    process.platform !== 'linux' ||
    process.getuid() !== 0 ||
    fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd' ||
    !process.send
  )
    throw Error('Композиция допускается только в disposable GH root IPC fixture');
  return true;
}

export function compositionClosureKind() {
  const kind = process.env.OCW_AUTHORITY_FIXTURE_CLOSURE_KIND;
  if (kind === undefined) return null;
  if (!compositionRequested() || !['stopped', 'terminal'].includes(kind))
    throw Error('Неверный закреплённый вид GH завершения');
  return kind;
}
export function compositionControllerKey() {
  if (!compositionRequested()) throw Error('Закрытая композиция не включена');
  const file = process.env.OCW_AUTHORITY_FIXTURE_CONTROLLER_KEY_FILE;
  if (typeof file !== 'string' || !isAbsolute(file)) throw Error('Нужен явный файл временного fixture ключа');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o7777) !== 0o600 || st.nlink !== 1 || st.size > 4096)
      throw Error('Неверное хранение fixture ключа');
    const buf = Buffer.alloc(4097),
      length = fs.readSync(fd, buf, 0, buf.length, 0);
    if (length > 4096) throw Error('Размер fixture ключа');
    const privateKey = createPrivateKey(buf.subarray(0, length));
    if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('Неверный тип fixture ключа');
    return { privateKey, publicKey: createPublicKey(privateKey) };
  } catch {
    throw Error('Неверный временный ключ GH композиции');
  } finally {
    fs.closeSync(fd);
  }
}

// Нет normalized response, signer или root permit: только реальные службы и public expected scope.
export async function serveAuthorityComposition({
  dir,
  taskId,
  request,
  controllerSpkiDerBase64,
  stateVersion,
  revoke,
  completionId,
  closeCanonical,
  readClosureState,
}) {
  if (!compositionRequested()) throw Error('Закрытая композиция не включена');
  const closureKind = compositionClosureKind();
  if (
    closureKind &&
    (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(completionId) ||
      typeof closeCanonical !== 'function' ||
      typeof readClosureState !== 'function')
  )
    throw Error('Неверные callbacks закреплённого завершения');
  const hash = (x) => createHash('sha256').update(x).digest('hex');
  const packToken = 'tfcu_' + randomBytes(32).toString('base64url'),
    token = 'ocwu_' + randomBytes(32).toString('base64url');
  const packFile = join(dir, 'composition-pack-authority.json'),
    ocwDir = join(dir, 'composition-ocw');
  fs.mkdirSync(ocwDir, { mode: 0o700 });
  const ocwFile = join(ocwDir, 'authority.json'),
    upstream = join(ocwDir, 'upstream-token'),
    client = join(dir, 'composition-client.json');
  const enrollment = (id, t) =>
    JSON.stringify({ id, role: 'authority', project: request.project, tokenSha256: hash(t) });
  fs.writeFileSync(packFile, enrollment('authority:composition-pack', packToken), { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(ocwFile, enrollment('authority:composition-root', token), { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(upstream, packToken, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(client, JSON.stringify({ schema: 1, token }), { mode: 0o600, flag: 'wx' });
  let pack, gateway;
  try {
    pack = await bootAuthorityFixture(dir, packFile);
    gateway = await bootTaskAuthorityFixture(ocwDir, ocwFile, pack.origin, upstream);
    await new Promise((resolve, reject) => {
      let busy = false,
        closed = false,
        completed = false;
      const deadline = setTimeout(() => finish(Error('Срок GH композиции истёк')), 600000);
      const disconnected = () => finish(Error('Родитель GH композиции отключён'));
      const finish = (error) => {
        if (closed) return;
        closed = true;
        clearTimeout(deadline);
        process.off('message', message);
        process.off('disconnect', disconnected);
        if (error) reject(error);
        else resolve();
      };
      const message = async (body) => {
        if (
          busy ||
          !body ||
          Object.keys(body).sort().join(',') !== 'command,id,protocol' ||
          body.protocol !== 'task-authority-composition/v1' ||
          typeof body.id !== 'string' ||
          !/^[a-zA-Z0-9-]{1,64}$/.test(body.id) ||
          !['revoke', 'shutdown', ...(closureKind ? ['close-' + closureKind] : [])].includes(body.command)
        )
          return finish(Error('Неверная команда GH композиции'));
        busy = true;
        try {
          if (body.command === 'close-' + closureKind) {
            if (!completed) await closeCanonical(closureKind);
            const canonical = await readClosureState();
            if (
              canonical.completionId !== completionId ||
              canonical.state !== (closureKind === 'stopped' ? 'stopped' : 'committed')
            )
              throw Error('Закреплённое завершение не подтверждено');
            completed = true;
            process.send({
              protocol: body.protocol,
              type: 'closed-canonical',
              id: body.id,
              kind: closureKind,
              completionId,
              state: canonical.state,
            });
            busy = false;
          } else if (body.command === 'revoke') {
            const result = await revoke();
            process.send({ protocol: body.protocol, type: 'revoked', id: body.id, state: result.control.state });
            busy = false;
          } else {
            process.send({ protocol: body.protocol, type: 'stopping', id: body.id });
            finish();
          }
        } catch {
          finish(Error('Команда GH композиции удержана'));
        }
      };
      process.on('message', message);
      process.once('disconnect', disconnected);
      process.send({
        protocol: 'task-authority-composition/v1',
        type: 'ready',
        origin: gateway.origin,
        ref: `tfc:pack/pack:${taskId}`,
        taskId,
        request,
        controllerSpkiDerBase64,
        stateVersion,
        clientFile: client,
        fixtureOnly: true,
        authorityReadPerformed: false,
        ...(closureKind ? { closureKind, completionId } : {}),
      });
    });
  } finally {
    await gateway?.stop();
    await pack?.stop();
    for (const file of [client, packFile]) fs.rmSync(file, { force: true });
    fs.rmSync(ocwDir, { recursive: true, force: true });
  }
}
