import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const maxBody = 65536;
const route =
  /^\/task-provisioner\/v1\/(stage|register|activate|read|pins|release|retry)$/;
const lifecycleRoute =
  /^\/tasks\/tfc%3Apack%2Fpack%3A[1-9]\d{0,14}\/reconciliation-(report|check-signed|accepted-recovery)$/;
const lifecycleBearer = /^Bearer ocw_[A-Za-z0-9_-]{43}$/;
const bearer = /^Bearer tfcv_[A-Za-z0-9_-]{43}$/;
function reply(
  res,
  code,
  body = { error: "Private provisioning unavailable" },
) {
  res.writeHead(code, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}
export function createIngress({
  key,
  cert,
  allowedPeer,
  expectedHost,
  backendPort = 8788,
  lifecyclePort = 8791,
}) {
  return https.createServer(
    { key, cert, minVersion: "TLSv1.2" },
    async (req, res) => {
      try {
        if (req.socket.remoteAddress !== allowedPeer) return reply(res, 403);
        const lifecycle = lifecycleRoute.test(req.url ?? "");
        if (
          req.method !== "POST" ||
          (!route.test(req.url ?? "") && !lifecycle) ||
          req.headers.host !== expectedHost
        )
          return reply(res, 404);
        const authHeader = lifecycle ? "authorization" : "x-ocw-provisioner";
        const forbidden = lifecycle ? "x-ocw-provisioner" : "authorization";
        const h = req.headersDistinct[authHeader];
        if (
          !h ||
          h.length !== 1 ||
          !(lifecycle ? lifecycleBearer : bearer).test(h[0])
        )
          return reply(res, 401);
        if (
          Object.keys(req.headers).some((k) =>
            [
              forbidden,
              "x-tfc-task-admission",
              "x-tfc-task-authority",
              "x-tfc-paired-authority",
              "x-firebase-appcheck",
              "proxy-authorization",
            ].includes(k),
          )
        )
          return reply(res, 403);
        if (
          !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
            req.headers["content-type"] ?? "",
          )
        )
          return reply(res, 415);
        const chunks = [];
        let bytes = 0;
        for await (const b of req) {
          bytes += b.length;
          if (bytes > maxBody) {
            reply(res, 413);
            return;
          }
          chunks.push(b);
        }
        const payload = Buffer.concat(chunks);
        if (!payload.length) return reply(res, 400);
        // Fixed loopback only; do not proxy arbitrary request/response headers.
        await new Promise((resolve) => {
          const upstream = http.request(
            {
              hostname: "127.0.0.1",
              port: lifecycle ? lifecyclePort : backendPort,
              method: "POST",
              path: req.url,
              headers: {
                "content-type": "application/json",
                "content-length": payload.length,
                [authHeader]: h[0],
              },
              timeout: 9000,
            },
            (incoming) => {
              let size = 0;
              const data = [];
              incoming.on("data", (b) => {
                size += b.length;
                if (size > 32768) incoming.destroy();
                else data.push(b);
              });
              incoming.on("error", () => {
                if (!res.headersSent) reply(res, 502);
                resolve();
              });
              incoming.on("end", () => {
                if (res.headersSent) return resolve();
                if (
                  !/^application\/json\b/i.test(
                    incoming.headers["content-type"] ?? "",
                  ) ||
                  size > 32768
                )
                  return (reply(res, 502), resolve());
                res.writeHead(incoming.statusCode, {
                  "content-type": "application/json",
                  "cache-control": "no-store",
                });
                res.end(Buffer.concat(data));
                resolve();
              });
            },
          );
          upstream.on("timeout", () => upstream.destroy());
          upstream.on("error", () => {
            if (!res.headersSent) reply(res, 503);
            resolve();
          });
          upstream.end(payload);
        });
      } catch {
        if (!res.headersSent && !res.destroyed) reply(res, 503);
      }
    },
  );
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const credential = process.env.CREDENTIALS_DIRECTORY;
  if (credential !== "/run/credentials/ocw-provisioner-ingress.service")
    process.exit(78);
  const server = createIngress({
    key: fs.readFileSync(join(credential, "server-key.pem")),
    cert: fs.readFileSync(join(credential, "server-cert.pem")),
    allowedPeer: "100.109.147.20",
    expectedHost: "dramatic-gold.tail6b44dc.ts.net:8444",
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 12000;
  server.keepAliveTimeout = 3000;
  server.maxConnections = 16;
  server.listen(8444, "100.106.174.119");
  process.once("SIGTERM", () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
