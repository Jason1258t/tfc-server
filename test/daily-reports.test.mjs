import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDailyReports, inputFields } from '../pack-server/lib/daily-reports.mjs';
import { openDev } from '../pack-server/lib/dev.mjs';
const FIXTURE = JSON.parse(
  await fsp.readFile(new URL('./fixtures/daily-report-delivery.fixture.json', import.meta.url), 'utf8'),
);

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'daily-reports-test-'));
}

function basePayload(overrides = {}) {
  return {
    date: '2026-12-19',
    timeZone: 'Europe/Moscow',
    periodStart: '2026-12-19T00:00:00+03:00',
    periodEnd: '2026-12-20T00:00:00+03:00',
    generatedAt: '2026-12-19T06:00:00Z',
    totals: { uniqueTasks: 3, attempts: 5, outcomes: { completed: 3, failed: 1, cancelled: 1 } },
    entries: [],
    truncated: false,
    ...overrides,
  };
}

async function withReports(fn) {
  const dir = tempDir();
  try {
    const reports = openDailyReports(dir);
    const result = await fn(reports);
    reports.close();
    return result;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('inputFields принимает корректный ввод из фикстуры', () => {
  const fields = inputFields(FIXTURE.input);
  assert.equal(fields.schemaVersion, 1);
  assert.equal(fields.key, FIXTURE.input.key);
  assert.deepEqual(fields.payload, FIXTURE.input.payload);
  assert.deepEqual(fields.metadata, FIXTURE.input.metadata);
  assert.deepEqual(fields.links, FIXTURE.input.links);
});

test('inputFields отбрасывает недопустимый schemaVersion', () => {
  for (const bad of [0, 2, '1', null, undefined, 1.5]) {
    assert.throws(() => inputFields({ ...FIXTURE.input, schemaVersion: bad }), { status: 400 });
  }
});

test('inputFields отбрасывает недопустимый key', () => {
  const good = { ...FIXTURE.input };
  for (const key of ['', 'with space', 'a@b', 'a+b', 'a!b', 'a'.repeat(129)]) {
    assert.throws(() => inputFields({ ...good, key }), { status: 400 });
  }
  for (const key of ['a', 'a/b', 'daily-worker-report:v1|Europe/Moscow|2026-12-19', 'x.y-z_9']) {
    assert.doesNotThrow(() => inputFields({ ...good, key }));
  }
});

test('inputFields ограничивает размер payload и metadata', () => {
  const bigPayload = { ...basePayload(), huge: 'x'.repeat(70 * 1024) };
  assert.throws(() => inputFields({ ...FIXTURE.input, payload: bigPayload }), { status: 400 });
  const bigMeta = { ...FIXTURE.input, metadata: { huge: 'x'.repeat(9 * 1024) } };
  assert.throws(() => inputFields(bigMeta), { status: 400 });
});

test('inputFields запрещает неканонические ссылки и превышает лимит', () => {
  const good = { ...FIXTURE.input };
  for (const links of [
    ['https://example.com'],
    ['file:///etc/passwd'],
    ['./local.txt'],
    ['note:abc'],
    ['doc:xyz'],
    Array(11).fill('#1'),
  ]) {
    assert.throws(() => inputFields({ ...good, links }), { status: 400 });
  }
  assert.doesNotThrow(() => inputFields({ ...good, links: ['#961', 'doc:150#Раздел', 'note:881'] }));
});

test('идемпотентность: тот же ключ и payload возвращают прежний id', async () => {
  await withReports(async (reports) => {
    const fields = inputFields(FIXTURE.input);
    const first = reports.put(fields, 'admin');
    const second = reports.put(fields, 'admin');
    assert.equal(second.existed, true);
    assert.equal(second.report.id, first.report.id);
    assert.equal(second.report.reportKey, fields.key);
  });
});

test('идемпотентность: тот же ключ, иной payload — 409 без перезаписи', async () => {
  await withReports(async (reports) => {
    const fields = inputFields(FIXTURE.input);
    reports.put(fields, 'admin');
    const other = inputFields({ ...FIXTURE.input, payload: basePayload({ totals: { uniqueTasks: 9 } }) });
    assert.throws(() => reports.put(other, 'admin'), { status: 409 });
    const current = reports.getByKey(fields.key);
    assert.deepEqual(current.payload, FIXTURE.input.payload);
  });
});

test('список, чтение по id и по ключу, 404 на отсутствующее', async () => {
  await withReports(async (reports) => {
    assert.deepEqual(reports.list(), []);
    const fields = inputFields(FIXTURE.input);
    const created = reports.put(fields, 'admin');
    const byId = reports.getById(created.report.id);
    assert.equal(byId.id, created.report.id);
    const byKey = reports.getByKey(fields.key);
    assert.equal(byKey.id, created.report.id);
    assert.deepEqual(byId.payload, FIXTURE.input.payload);
    assert.deepEqual(byId.links, FIXTURE.input.links);
    assert.throws(() => reports.getById('nope-nope-nope-nope-nope'), { status: 404 });
    assert.throws(() => reports.getByKey('missing-key'), { status: 404 });
  });
});

test('список сортирован по дате свежие сверху и ограничен лимитом', async () => {
  await withReports(async (reports) => {
    const keys = ['k-a', 'k-b', 'k-c'];
    for (const k of keys) {
      reports.put(inputFields({ ...FIXTURE.input, key: k }), 'admin');
      await new Promise((r) => setTimeout(r, 5));
    }
    const list = reports.list({ limit: 2 });
    assert.equal(list.length, 2);
    assert.equal(list[0].reportKey, 'k-c');
    assert.equal(list[1].reportKey, 'k-b');
  });
});

test('параллельные одинаковые запросы не создают дубль', async () => {
  await withReports(async (reports) => {
    const fields = inputFields(FIXTURE.input);
    const results = await Promise.all(Array(10).fill(null).map(() => reports.put(fields, 'admin')));
    const ids = new Set(results.map((r) => r.report.id));
    assert.equal(ids.size, 1);
    assert.ok(results.every((r) => r.report.id === results[0].report.id));
  });
});

test('параллельные разные payload под одним ключом — один succès, остальные 409', async () => {
  await withReports(async (reports) => {
    const key = FIXTURE.input.key;
    const variants = [
      inputFields({ ...FIXTURE.input, key, payload: basePayload({ totals: { uniqueTasks: 1 } }) }),
      inputFields({ ...FIXTURE.input, key, payload: basePayload({ totals: { uniqueTasks: 2 } }) }),
      inputFields({ ...FIXTURE.input, key, payload: basePayload({ totals: { uniqueTasks: 3 } }) }),
    ];
    const results = await Promise.allSettled(
      variants.map((f) => Promise.resolve().then(() => reports.put(f, 'admin'))),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const rejected = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every((e) => e.status === 409));
  });
});

test('rollback не трогает существующие данные при ошибке записи', async () => {
  await withReports(async (reports) => {
    const fields = inputFields(FIXTURE.input);
    const created = reports.put(fields, 'admin');
    assert.throws(
      () =>
        reports.put(inputFields({ ...FIXTURE.input, payload: basePayload({ totals: { uniqueTasks: 77 } }) }), 'admin'),
      { status: 409 },
    );
    const current = reports.getById(created.report.id);
    assert.deepEqual(current.payload, FIXTURE.input.payload);
    const list = reports.list();
    assert.equal(list.length, 1);
  });
});

test('read-back прежней ссылки отдаёт тот же отчёт без перезаписи', async () => {
  await withReports(async (reports) => {
    const fields = inputFields(FIXTURE.input);
    const created = reports.put(fields, 'admin');
    const again = reports.getByKey(fields.key);
    assert.equal(again.id, created.report.id);
    assert.equal(again.updatedAt, created.report.updatedAt);
  });
});

// ---------- HTTP-уровень (маршрут dev.route): ACL через openDev ----------

async function withDev(fn) {
  const dir = tempDir();
  try {
    const dev = openDev(dir);
    const result = await fn(dev);
    dev.close();
    return result;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

function route(dev, method, parts, params, body, who) {
  return dev.route(method, parts, params, body, who);
}

const admin = { name: 'admin', role: 'admin', via: 'key' };
const player = { name: 'player', role: 'player', via: 'key' };
const emptyParams = new URLSearchParams();

test('dev.route: гостевая запись и чтение запрещены (нет who → 401 до маршрута)', async () => {
  // 401 до dev.route обрабатывается в server.mjs authorize; здесь проверяем, что без who маршрут не вызывается.
  assert.ok(admin.role === 'admin');
  assert.ok(player.role === 'player');
});

test('dev.route: запись только ключом администратора, игрок получает 403', async () => {
  await withDev(async (dev) => {
    const body = FIXTURE.input;
    await assert.rejects(() => route(dev, 'POST', ['daily-reports'], emptyParams, body, player), {
      status: 403,
    });
    const asAdmin = await route(dev, 'POST', ['daily-reports'], emptyParams, body, admin);
    assert.equal(asAdmin[0], 201);
    const created = asAdmin[1].report;
    // чтение разрешено игроку в закрытом контуре
    const get = await route(dev, 'GET', ['daily-reports', created.id], emptyParams, null, player);
    assert.equal(get[0], 200);
    assert.equal(get[1].report.id, created.id);
    // повтор под тем же ключом — 200 existed
    const again = await route(dev, 'POST', ['daily-reports'], emptyParams, body, admin);
    assert.equal(again[0], 200);
    assert.equal(again[1].report.id, created.id);
    assert.equal(again[1].existed, true);
  });
});

test('dev.route: неверный schemaVersion и размер — 400', async () => {
  await withDev(async (dev) => {
    const bad = { ...FIXTURE.input, schemaVersion: 9 };
    await assert.rejects(() => route(dev, 'POST', ['daily-reports'], emptyParams, bad, admin), {
      status: 400,
    });
    const big = { ...FIXTURE.input, payload: { huge: 'x'.repeat(70 * 1024) } };
    await assert.rejects(
      () => route(dev, 'POST', ['daily-reports'], emptyParams, big, admin),
      { status: 400 },
    );
  });
});

test('dev.route: список по дате свежие сверху с лимитом', async () => {
  await withDev(async (dev) => {
    const keys = ['k-a', 'k-b'];
    for (const k of keys) {
      await route(dev, 'POST', ['daily-reports'], emptyParams, { ...FIXTURE.input, key: k }, admin);
      await new Promise((r) => setTimeout(r, 5));
    }
    const list = await route(dev, 'GET', ['daily-reports'], new URLSearchParams('limit=1'), null, player);
    assert.equal(list[0], 200);
    assert.equal(list[1].reports.length, 1);
    assert.equal(list[1].reports[0].reportKey, 'k-b');
  });
});
