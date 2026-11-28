import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withNativeExecutorFixture } from './lib/native-executor-fixture.mjs';

// Exclude only authentication metadata. Everything else, including receipts,
// journals and audits, must remain byte-for-byte equivalent for rejected writes.
function snapshot(store, directory) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  const rows = Object.fromEntries(tables.filter(({ name }) => !['sessions', 'api_tokens'].includes(name)).map(({ name }) =>
    [name, store.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
  const files = fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).sort().map(name => [name, fs.readFileSync(name)]);
  return { rows, files };
}

await withNativeExecutorFixture('write-generation', async ({ app, store, epoch: oldEpoch, headers: oldHeaders, cookie, owner, filesDir, password }) => {
  const inject = (method, url, headers, payload) => app.inject({ method, url: `/api/v1${url}`, headers, payload });
  const get = async url => {
    const result = await inject('GET', url, { cookie });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };
  const nonce = crypto.randomUUID(), id = crypto.randomUUID(), at = new Date().toISOString();
  store.db.prepare("INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,executor,created_at,updated_at) VALUES(?,?,?,?,?,'{}','completed','node',?,?)")
    .run(id, owner, nonce, 'chat', 'session:42', at, at);
  const config = await get('/cloud/config');
  const webSearch = await get('/cloud/web-search/config');
  const agents = await get('/agents');
  const fixtures = [
    ['PUT', '/cloud/config', { ...config, providers: [{ id: 'fixture', name: 'Fixture', baseUrl: 'https://fixture.invalid/v1', catalogId: '', apiKey: 'fixture', protocol: 'openai-chat', serves: ['chat'] }], llmModel: { providerId: 'fixture', model: 'fixture' } }, 200],
    ['PUT', '/cloud/web-search/config', { ...webSearch, allowFetch: !webSearch.allowFetch }, 200],
    ['PUT', '/cloud/bilibili/credentials', { cookie: 'TEST=fixture' }, 200],
    ['POST', '/agents', { name: 'Generation fixture' }, 201],
    ['POST', '/bot/memories', { scope: 'owner', scopeId: '', kind: 'preference', content: 'Fixture memory', source: 'user:management' }, 200],
    ['POST', '/gateway/accounts', { channel: 'ilink', agentId: agents.agents[0].id, enabled: false }, 200],
    ['POST', '/cloud/mcp', { name: 'Generation fixture', transport: 'streamable-http', url: 'https://fixture.invalid/mcp', enabled: false, auth: 'none', timeoutMs: 3000, disabledTools: [] }, 200],
  ];
  // Simulate the fence rotation, not the release tool's backup restore procedure.
  store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(crypto.randomUUID());
  const baseline = snapshot(store, filesDir);
  for (const [method, url, payload] of fixtures) {
    for (const headers of [{ cookie }, oldHeaders]) {
      const result = await inject(method, url, headers, payload);
      assert.equal(result.statusCode, 409, `${method} ${url}: ${result.body}`);
      assert.deepEqual(result.json(), { error: 'records_generation_changed' });
      assert.deepEqual(snapshot(store, filesDir), baseline, `${method} ${url}: rejected write changed state`);
    }
  }
  for (const headers of [{ cookie }, oldHeaders]) {
    const read = await inject('GET', `/cloud/original-receipts/${nonce}?kind=task`, headers);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json(), { status: 'confirmed' });
    assert.deepEqual(snapshot(store, filesDir), baseline, 'historical receipt lookup is read-only');
  }
  const login = await inject('POST', '/auth/password/login', {}, { password });
  assert.equal(login.statusCode, 200, login.body);
  const { epoch } = login.json();
  assert.ok(epoch && epoch !== oldEpoch);
  const headers = { cookie: login.headers['set-cookie'].split(';')[0], 'x-wangke-data-epoch': epoch };
  for (const [method, url, payload, status] of fixtures) {
    const before = snapshot(store, filesDir);
    const result = await inject(method, url, headers, payload);
    assert.equal(result.statusCode, status, `${method} ${url}: ${result.body}`);
    assert.notDeepEqual(snapshot(store, filesDir), before, `${method} ${url}: current-generation control must persist`);
  }
  console.log(`PASS: ${fixtures.length} write routes rejected missing and stale generation with no SQLite or file effects; current writes and historical receipt reads work`);
});
