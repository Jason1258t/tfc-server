import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { createIngress } from "../maintenance/ocw-provisioner/private-ingress.mjs";
test("private TLS ingress exact path/method/peer/header/host and bounded transport", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-ingress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = join(dir, "cert.pem"),
    key = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=private.test",
      "-addext",
      "subjectAltName=DNS:private.test",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  let count = 0;
  const api = http.createServer(async (req, res) => {
    count++;
    let raw = "";
    for await (const b of req) raw += b;
    assert.match(req.headers["x-ocw-provisioner"], /^Bearer tfcv_/);
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(raw);
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  let lifecycleCount = 0;
  const lifecycleApi = http.createServer(async (req, res) => {
    lifecycleCount++;
    let raw = "";
    for await (const b of req) raw += b;
    assert.match(req.headers.authorization, /^Bearer ocw_/);
    assert.equal(req.headers["x-ocw-provisioner"], undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(raw);
  });
  lifecycleApi.listen(0, "127.0.0.1");
  await once(lifecycleApi, "listening");
  t.after(() => lifecycleApi.close());
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  async function server(allowedPeer) {
    const s = createIngress({
      ...tls,
      allowedPeer,
      expectedHost: "private.test:8444",
      backendPort: api.address().port,
      lifecyclePort: lifecycleApi.address().port,
    });
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    t.after(() => s.close());
    return s;
  }
  const s = await server("127.0.0.1"),
    blocked = await server("127.0.0.2");
  const call = (
    svc,
    {
      path = "/task-provisioner/v1/read",
      method = "POST",
      host = "private.test:8444",
      headers = {},
      body = '{"schema":1}',
      auth = true,
    } = {},
  ) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "127.0.0.1",
          port: svc.address().port,
          servername: "private.test",
          ca: tls.cert,
          method,
          path,
          headers: {
            host,
            "content-type": "application/json",
            ...(auth
              ? { "x-ocw-provisioner": "Bearer tfcv_" + "a".repeat(43) }
              : {}),
            ...headers,
          },
        },
        (res) => {
          let raw = "";
          res.on("data", (v) => (raw += v));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: JSON.parse(raw) }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  assert.equal((await call(blocked)).status, 403);
  assert.equal((await call(s, { path: "/health" })).status, 404);
  assert.equal(
    (await call(s, { path: "/task-provisioner/v1/read?x=1" })).status,
    404,
  );
  assert.equal((await call(s, { method: "GET", body: "" })).status, 404);
  assert.equal((await call(s, { host: "evil.test" })).status, 404);
  assert.equal((await call(s, { auth: false })).status, 401);
  assert.equal(
    (await call(s, { headers: { authorization: "Bearer leaked" } })).status,
    403,
  );
  assert.equal(count, 0);
  assert.deepEqual(await call(s), { status: 200, body: { schema: 1 } });
  assert.equal(count, 1);
  const controller = { authorization: "Bearer ocw_" + "b".repeat(43) };
  const lifecycle = "/tasks/tfc%3Apack%2Fpack%3A1186/reconciliation-report";
  assert.equal(
    (await call(s, { path: lifecycle, headers: controller })).status,
    403,
  );
  assert.equal((await call(s, { path: lifecycle, auth: false })).status, 401);
  assert.equal(
    (
      await call(s, {
        path: lifecycle + "/extra",
        auth: false,
        headers: controller,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(s, {
        path: lifecycle + "?x=1",
        auth: false,
        headers: controller,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(s, {
        path: lifecycle,
        auth: false,
        headers: controller,
        method: "GET",
        body: "",
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(s, {
        path: "/tasks/tfc%3Apack%2Fpack%3A1186/notes",
        auth: false,
        headers: controller,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(s, {
        path: "/task-provisioner/v1/read",
        auth: false,
        headers: controller,
      })
    ).status,
    401,
  );
  assert.equal(lifecycleCount, 0);
  assert.deepEqual(
    await call(s, { path: lifecycle, auth: false, headers: controller }),
    { status: 200, body: { schema: 1 } },
  );
  assert.deepEqual(
    await call(s, {
      path: lifecycle.replace("report", "check-signed"),
      auth: false,
      headers: controller,
    }),
    { status: 200, body: { schema: 1 } },
  );
  const recovery=lifecycle.replace("report","accepted-recovery");
  assert.equal((await call(s,{path:recovery,auth:false})).status,401);
  assert.equal((await call(s,{path:recovery,headers:controller})).status,403);
  assert.equal((await call(s,{path:recovery+"?x=1",auth:false,headers:controller})).status,404);
  assert.deepEqual(await call(s,{path:recovery,auth:false,headers:controller}),{status:200,body:{schema:1}});
  assert.equal(lifecycleCount, 3);
  assert.equal(count, 1);
  assert.equal((await call(s, { path: "/task-provisioner/v1/retry", auth: false })).status, 401);
  assert.equal((await call(s, { path: "/task-provisioner/v1/retry?extra=1" })).status, 404);
  assert.equal((await call(s, { path: "/task-provisioner/v1/retry", headers: controller })).status, 403);
  assert.deepEqual(await call(s, { path: "/task-provisioner/v1/retry" }), {status:200,body:{schema:1}});
  assert.equal(count, 2);
});
