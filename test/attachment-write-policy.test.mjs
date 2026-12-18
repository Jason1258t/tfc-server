import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeAttachmentRequest, isAttachmentWrite } from '../pack-server/lib/attachment-write-policy.mjs';
import { HttpError } from '../pack-server/lib/util.mjs';

const writerRoutes = [
  ['POST', ['files']],
  ['DELETE', ['files', 'fixture-media']],
  ['POST', ['dev', 'tasks', '7', 'files']],
  ['DELETE', ['dev', 'files', 'fixture-dev-attachment']],
];
const siteReader = { via: 'site', role: 'site', player: false };
const rawWorker = { via: 'key', role: 'worker' };

function fixture(authorize) {
  const effects = [];
  return {
    effects,
    async serve(method, parts, dispatch) {
      const current = await authorizeAttachmentRequest(method, parts, authorize);
      effects.push({ method, parts, current, dispatch });
    },
  };
}

test('existing media and dev attachment writes allow only legitimate site and pack-key writers', async () => {
  for (const role of ['player', 'admin']) {
    for (const current of [
      { via: 'site', player: true, role },
      { via: 'key', role },
    ]) {
      const { serve, effects } = fixture(async () => current);
      for (const [method, parts] of writerRoutes) await serve(method, parts, 'storage');
      assert.equal(effects.length, writerRoutes.length);
      assert.ok(effects.every((e) => e.current === current));
    }
  }
});

test('read-only principals never reach storage or compatibility forwarding on attachment writes', async () => {
  const noWriter = [
    siteReader,
    rawWorker,
    { via: 'site', role: 'admin', player: false },
    { via: 'site', role: 'worker', player: true },
    { via: 'site', role: 'player', player: 'true' },
    { via: 'unknown', role: 'admin', player: true },
  ];
  for (const current of noWriter) {
    const { serve, effects } = fixture(async () => current);
    for (const [method, parts] of writerRoutes) {
      await assert.rejects(serve(method, parts, 'storage'), { status: 403 });
      if (parts[0] === 'dev') await assert.rejects(serve(method, parts, 'proxy'), { status: 403 });
    }
    assert.deepEqual(effects, []);
  }
});

test('authenticated anonymous Firebase and existing worker readers retain their original read routes', async () => {
  for (const current of [siteReader, rawWorker]) {
    const { serve, effects } = fixture(async () => current);
    const routes = [
      ['GET', ['files']],
      ['GET', ['files', 'events']],
      ['GET', ['files', 'fixture-media', 'content']],
      ['GET', ['dev', 'tasks', '7', 'files']],
      ['GET', ['dev', 'files', 'fixture-dev-attachment', 'content']],
    ];
    for (const [method, parts] of routes) await serve(method, parts, 'read');
    assert.equal(effects.length, routes.length);
  }
  for (const parts of [
    ['files', 'fixture-media', 'content'],
    ['dev', 'files', 'fixture-dev-attachment', 'content'],
  ]) {
    assert.equal(isAttachmentWrite('HEAD', parts), false);
    assert.equal(isAttachmentWrite('OPTIONS', parts), false);
  }
});

test('existing auth and App Check failures propagate before any dispatch', async () => {
  for (const error of [
    new HttpError(401, 'Fixture authentication denied'),
    new HttpError(401, 'Fixture App Check denied'),
  ]) {
    const { serve, effects } = fixture(async () => {
      throw error;
    });
    await assert.rejects(serve('GET', ['files'], 'read'), (actual) => actual === error);
    for (const [method, parts] of writerRoutes)
      await assert.rejects(serve(method, parts, 'storage'), (actual) => actual === error);
    assert.deepEqual(effects, []);
  }
});

test('worker report, unrelated tracker and non-mutating attachment operations are not reclassified', () => {
  for (const [method, parts] of [
    ['POST', ['site', 'reports']],
    ['POST', ['dev', 'worker', 'session']],
    ['PATCH', ['dev', 'tasks', '7']],
    ['POST', ['dev', 'tasks', '7', 'prepare']],
    ['DELETE', ['dev', 'tasks', '7']],
    ['POST', ['dev', 'tasks', '7', 'files', 'extra']],
  ])
    assert.equal(isAttachmentWrite(method, parts), false);
});
