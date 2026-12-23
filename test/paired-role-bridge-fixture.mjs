// Только mTLS/protocol fixture: нет независимых UID, Root DB или genuine custody assertions.
import fs from 'node:fs';
import https from 'node:https';
import { sign, createPrivateKey } from 'node:crypto';
import { parsePairedProfile } from '../pack-server/lib/paired-profile.mjs';
import { pairedBridgeTarget, configuredPairedBridgeProtocols } from '../pack-server/lib/paired-bridge-client.mjs';
const [profileFile, signersFile, faultFile] = process.argv.slice(2);
const c = parsePairedProfile(profileFile),
  b = c.raw.bridge,
  signers = JSON.parse(fs.readFileSync(signersFile));
const target = pairedBridgeTarget(c);
const server = https.createServer(
  {
    key: fs.readFileSync(b.clientKeyFile),
    cert: fs.readFileSync(b.clientCertFile),
    ca: fs.readFileSync(b.caFile),
    requestCert: true,
    rejectUnauthorized: true,
  },
  async (req, res) => {
    try {
      let input = '',
        size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 16384) throw Error();
        input += part;
      }
      const request = JSON.parse(input),
        fault = JSON.parse(fs.readFileSync(faultFile));
      if (
        req.method !== 'POST' ||
        req.url !== '/ocw-paired-authority/v1/' + request.operation ||
        JSON.stringify(request.target) !== JSON.stringify(target)
      )
        throw Error();
      if (fault.redirect) {
        res.writeHead(302, { location: 'https://example.invalid/' });
        return res.end();
      }
      const rootHold = {
        grant: {
          scopeHash: b.rootScopeHash,
          owner: b.admissionId,
          claim: c.request.claimIdentity,
          invocation: c.request.invocation,
          runnerUid: b.runnerUid,
          boot: b.boot,
        },
        lane: { owner: b.admissionId, runnerUid: b.runnerUid },
        profile: { scopeHash: b.rootScopeHash, owner: b.admissionId },
        state: 'reserved',
        mode: 'normal',
        cancellation: 'none',
        retention: 'canonical-closure-only/v1',
        validUntil: Date.now() + 2000,
      };
      if (fault.state) rootHold.state = fault.state;
      if (fault.mode) rootHold.mode = fault.mode;
      if (fault.state === 'released') rootHold.lane = null;
      if (fault.drained) {
        rootHold.state = 'drained-held';
        rootHold.mode = 'hold';
      }
      if (fault.noLane) rootHold.lane.owner = 'foreign';
      let body;
      if (request.operation === 'handshake')
        body = {
          protocols: { ...configuredPairedBridgeProtocols(c) },
          rolePinsSha256: fault.badPins ? '0'.repeat(64) : c.rolePinsSha256,
        };
      else if (request.operation === 'exclude') body = { rootHold };
      else
        body = {
          controllerSignature: sign(
            null,
            Buffer.from(request.data.message),
            createPrivateKey(signers.controller),
          ).toString('base64'),
          observerSignature: sign(null, Buffer.from(request.data.message), createPrivateKey(signers.observer)).toString(
            'base64',
          ),
          rootHold,
        };
      if (fault.oldHandshake && body.protocols) body.rootHold = rootHold;
      if (fault.notReady && body.protocols) delete body.protocols.effect;
      const reply = {
        protocol: request.protocol,
        operation: request.operation,
        nonce: request.nonce,
        target: request.target,
        body,
      };
      if (fault.wrongTarget) reply.target = { ...reply.target, rootScopeHash: 'f'.repeat(64) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply));
    } catch {
      res.writeHead(403);
      res.end('{}');
    }
  },
);
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
process.once('SIGTERM', () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
