#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Keep the direct Node entry used by e2e-all without writing a test bundle to disk.
const { outputFiles } = await build({ stdin: { contents: `
  export * from './apps/web/src/api/modelListCache';
  export { createAccountLifecycle } from './apps/web/src/client/account-lifecycle';
`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'node' });
const { createAccountLifecycle, clearModelLists, modelListCacheKey, pruneModelLists, readModelList, writeModelList } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

test('normalized addresses share a key, different credentials, protocols and scopes do not', async () => {
  const connection = { baseUrl: 'https://a.invalid/v1', apiKey: 'fixture' };
  const key = await modelListCacheKey(connection);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(await modelListCacheKey({ ...connection, baseUrl: ` ${connection.baseUrl}/ ` }), key);
  for (const changed of [{ apiKey: 'different' }, { protocol: 'anthropic' }, { cacheScope: 'other' }]) {
    assert.notEqual(await modelListCacheKey({ ...connection, ...changed }), key);
  }
});

test('model discoveries never consult or alter old disk entries, even on A → B → A', t => {
  const original = JSON.stringify({ version: 1, entries: { x: { ids: ['old'], updatedAt: Date.now() } } });
  const storage = new Map([['wangke-model-list', original]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: t.mock.fn(key => storage.get(key)), setItem: t.mock.fn((key, value) => storage.set(key, value)),
    removeItem: t.mock.fn(key => storage.delete(key)),
  } });
  t.after(() => { delete globalThis.localStorage; });
  const session = createAccountLifecycle(), a = session.acquire('A');
  assert.equal(readModelList(a, 'x'), null);
  writeModelList(a, 'x', [{ id: 'a-model' }]);
  assert.deepEqual(readModelList(a, 'x').ids, ['a-model']);
  const b = session.acquire('B');
  assert.equal(readModelList(b, 'x'), null);
  assert.throws(() => writeModelList(a, 'x', []), /client_account_changed/);
  writeModelList(b, 'x', [{ id: 'b-model' }]);
  assert.equal(readModelList(session.acquire('A'), 'x'), null);
  for (const spy of Object.values(localStorage)) assert.equal(spy.mock.callCount(), 0);
  assert.equal(storage.get('wangke-model-list'), original);
});

test('empty lists, TTL, detached values and bounded eviction within one lifetime', t => {
  const lifetime = createAccountLifecycle().acquire('A');
  const clock = t.mock.method(Date, 'now', () => 1_000_000);
  writeModelList(lifetime, 'empty', []);
  assert.deepEqual(readModelList(lifetime, 'empty').ids, []);
  assert.equal(readModelList(lifetime, 'empty').stale, false);
  clock.mock.mockImplementation(() => 1_000_000 + 86_400_000);
  assert.equal(readModelList(lifetime, 'empty').stale, true);
  const source = [{ id: 'first' }];
  writeModelList(lifetime, 'empty', source);
  source[0].id = 'changed';
  readModelList(lifetime, 'empty').models[0].id = 'changed again';
  assert.deepEqual(readModelList(lifetime, 'empty').models, [{ id: 'first' }]);
  for (let i = 0; i < 32; i++) writeModelList(lifetime, String(i), [{ id: String(i) }]);
  assert.equal(readModelList(lifetime, 'empty'), null);
  pruneModelLists(lifetime, ['31']);
  assert.equal(readModelList(lifetime, '30'), null);
  assert.deepEqual(readModelList(lifetime, '31').ids, ['31']);
  clearModelLists(lifetime);
  assert.equal(readModelList(lifetime, '31'), null);
});
