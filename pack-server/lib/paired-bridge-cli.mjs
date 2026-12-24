import https from 'node:https';
import tls from 'node:tls';
import { X509Certificate, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parsePairedProfile, readPairedTlsFile, pairedHash } from './paired-profile.mjs';
import { pairedBridgeTarget } from './paired-bridge-client.mjs';

const transient = new Set(['ETIMEDOUT','ECONNRESET','EPIPE','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED']);
let terminal = false;
try {
  if (process.argv.length !== 5 || !['handshake', 'attest', 'exclude'].includes(process.argv[3])) throw Error();
  const config = parsePairedProfile(process.argv[2]),
    operation = process.argv[3],
    chunks = [];
  let size = 0;
  if (pairedHash(config.raw) !== process.argv[4]) throw Error();
  for await (const part of process.stdin) {
    size += part.length;
    if (size > 16384) throw Error();
    chunks.push(part);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (
    Object.keys(request).sort().join(',') !== 'data,nonce,operation,protocol,target' ||
    request.protocol !== 'ocw-paired-authority/v1' ||
    request.operation !== operation ||
    typeof request.nonce !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.nonce) ||
    !isDeepStrictEqual(request.target, pairedBridgeTarget(config))
  )
    throw Error();
  terminal = config.request.profileId === 'bounded-engineering-v1' &&
    (operation === 'attest' ? JSON.parse(request.data.message)?.[2] === 'terminal' :
      operation === 'exclude' && request.data.binding?.phase === undefined);
  const bridge = config.raw.bridge,
    url = new URL('/ocw-paired-authority/v1/' + operation, bridge.origin),
    input = Buffer.from(JSON.stringify(request));
  const result = await new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'POST',
        rejectUnauthorized: true,
        ca: readPairedTlsFile(bridge.caFile),
        cert: readPairedTlsFile(bridge.clientCertFile),
        key: readPairedTlsFile(bridge.clientKeyFile, true),
        headers: { 'content-type': 'application/json', 'content-length': input.length },
        checkServerIdentity(host, cert) {
          const error = tls.checkServerIdentity(host, cert);
          if (error) return error;
          const publicKey = new X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' });
          if (createHash('sha256').update(publicKey).digest('hex') !== bridge.serverSpkiSha256)
            return Error('Bridge pin');
        },
      },
      (res) => {
        const out = [];
        let total = 0;
        res.on('data', (part) => {
          total += part.length;
          if (total > 32768) {
            res.destroy();
            reject(Error());
          } else out.push(part);
        });
        res.on('error', () => reject(Error()));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(Object.assign(Error(),{code:res.statusCode>=500 && res.statusCode<600?'ETIMEDOUT':undefined}));
          try {
            resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
          } catch {
            reject(Error());
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(Object.assign(Error(),{code:'ETIMEDOUT'})), terminal ? 4500 : 2500);
    req.once('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(input);
  });
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write('Независимый bridge недоступен\n');
  process.exitCode = terminal && transient.has(error?.code) ? 2 : 1;
}
