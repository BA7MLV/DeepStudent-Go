import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PluginService } from '../apps/api/src/plugins/service.ts';
import { SystemFiles } from '../apps/api/src/storage/system-files.ts';
import { withNativeExecutorFixture } from './lib/native-executor-fixture.mjs';

await withNativeExecutorFixture('remote-write-generation', async ({ app, store, owner, epoch, headers, cookie, filesDir, password }) => {
  const signed = { ...headers, 'x-wangke-account': owner };
  const login = async () => {
    const result = await app.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password } });
    assert.equal(result.statusCode, 200, result.body);
    return { ...signed, cookie: result.headers['set-cookie'].split(';')[0], 'x-wangke-data-epoch': result.json().epoch };
  };
  const rpc = async (endpoint, args, requestHeaders = signed) => {
    const method = `clientRuntime/${endpoint}`;
    const result = await app.inject({ method: 'POST', url: `/api/${method}`, headers: requestHeaders,
      payload: { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } } });
    assert.equal(result.statusCode, 200, result.body);
    return result.json().result;
  };
  const take = async (endpoint, args, headers) => {
    const result = await rpc(endpoint, args, headers);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  };
  const reject = async (endpoint, args, headers, code) => {
    const result = await rpc(endpoint, args, headers);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.details?.code ?? result.error.code, code, JSON.stringify(result));
  };
  const rotate = () => store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(crypto.randomUUID());
  const snapshot = () => {
    const rows = Object.fromEntries(['app_state', 'cloud_records', 'client_commands', 'task_session_commands', 'cloud_tasks', 'client_changes', 'system_file_entries', 'system_file_intents'].map(table => [table, store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    const files = fs.readdirSync(filesDir, { recursive: true, withFileTypes: true }).map(entry => {
      const name = path.join(entry.parentPath, entry.name);
      return [name, entry.isFile() ? fs.readFileSync(name) : null];
    }).sort(([a], [b]) => a.localeCompare(b));
    return { rows, files };
  };

  const catalog = (await take('read', { request: { kind: 'catalog' } })).value;
  const plugin = catalog.plugins.find(value => value.id === 'flashcards');
  assert.ok(plugin);
  const layout = JSON.parse(catalog.layout.content);
  layout.instances.push({ id: 'fenced-fixture', pluginId: plugin.id, scope: { kind: 'account' } });
  await take('savePluginLayout', { request: { operationId: crypto.randomUUID(), epoch, content: JSON.stringify(layout), expected: catalog.layout.content, revision: catalog.layout.revision } });
  const pluginRequest = { pluginId: plugin.id, instanceId: 'fenced-fixture', revision: plugin.revision, args: {} };
  const request = { ...pluginRequest, method: 'state.write', operationId: crypto.randomUUID(), args: { data: { value: 'persist' }, expected: '{}', revision: 0 } };
  const createSession = { action: 'session.create', operationId: crypto.randomUUID(), title: 'Fenced session' };
  const preference = { operationId: crypto.randomUUID(), epoch, changes: [{ key: 'fontScale', expected: null, value: 'xlarge' }] };
  const resource = '/system/memory/remote-fence.md';
  const systemRoot = path.join(filesDir, 'system-files');
  const filename = path.join(systemRoot, crypto.createHash('sha256').update(owner).digest('hex'), 'system/memory/remote-fence.md');

  const pending = (operationId, pendingEpoch, content) => {
    store.systemFiles.withOperation(owner, operationId, () => store.db.transaction(() => {
      store.systemFiles.write(owner, resource, content);
      store.db.prepare("INSERT INTO client_commands(owner_id,operation_id,digest,status,result) VALUES(?,?,?,'completed','true')").run(owner, operationId, crypto.randomUUID());
    })(), { epoch: pendingEpoch, assertActive() {} });
    return store.systemFiles.entry(owner, resource).intent_id;
  };
  const op = crypto.randomUUID(), intentId = pending(op, epoch, 'same-generation file');
  const resolve = { id: intentId, observed: null, action: 'retry' };
  const unchanged = snapshot();
  for (const [badHeaders, code] of [[{ cookie, 'x-wangke-account': owner }, 'records_generation_changed'], [headers, 'client/forbidden'], [{ ...signed, 'x-wangke-account': 'other-account' }, 'client/forbidden']]) {
    await reject('command', { request }, badHeaders, code);
    await reject('delegation', { request: createSession }, badHeaders, code);
    await reject('setPreferences', { request: preference }, badHeaders, code);
    await reject('resolveFileIntent', resolve, badHeaders, code);
  }
  // Even historical DB rows and missing directories can be inspected with no mutations.
  fs.rmdirSync(path.dirname(filename));
  const withoutDirectory = snapshot();
  assert.equal((await take('receipt', { operationId: op }, { cookie })).code, 'file_intent_pending');
  assert.equal((await take('fileIntent', { id: intentId }, { cookie })).current, null);
  await take('delegation', { request: { action: 'models' } }, { cookie });
  store.transaction(() => {});
  assert.deepEqual(snapshot(), withoutDirectory);
  assert.notDeepEqual(unchanged, withoutDirectory);
  assert.equal((await take('resolveFileIntent', resolve)).status, 'applied');
  assert.equal(fs.readFileSync(filename, 'utf8'), 'same-generation file');
  assert.deepEqual(await take('receipt', { operationId: op }, { cookie }), { status: 'completed', value: true });

  const beforeRotateOp = crypto.randomUUID(), staleIntent = pending(beforeRotateOp, epoch, 'must stay pending');
  rotate();
  const afterRotation = await login(), stable = snapshot();
  await reject('command', { request }, signed, 'records_generation_changed');
  await reject('delegation', { request: createSession }, signed, 'records_generation_changed');
  await reject('setPreferences', { request: { ...preference, epoch: afterRotation['x-wangke-data-epoch'] } }, signed, 'records_generation_changed');
  await reject('setPreferences', { request: preference }, afterRotation, 'records_generation_changed');
  await reject('resolveFileIntent', { ...resolve, id: staleIntent, observed: 'same-generation file' }, afterRotation, 'records_generation_changed');
  assert.equal((await take('fileIntent', { id: staleIntent }, signed)).status, 'pending');
  assert.deepEqual(snapshot(), stable);
  const session = await take('delegation', { request: createSession }, afterRotation);
  assert.deepEqual(await take('delegation', { request: createSession }, afterRotation), session);
  assert.equal((await take('delegation', { request: { action: 'session.read', sessionId: session.sessionId } }, signed)).session.title, createSession.title);

  // Inject a trusted test handler behind real Typert dispatch. Pause before the
  // handler's durable effect and separately before host receipt publication.
  const prepare = PluginService.prototype.prepareInvocation;
  const flush = SystemFiles.prototype.flush;
  try {
    let dispatches = 0;
    for (const change of ['epoch', 'cookie', 'bearer']) {
      const active = await login();
      const anotherSession = await login();
      if (change !== 'epoch') {
        const issue = await app.inject({ method: 'POST', url: '/api/v1/auth/token', payload: { password } });
        assert.equal(issue.statusCode, 201);
        active.authorization = `Bearer ${issue.json().token}`;
        if (change === 'bearer') delete active.cookie;
      }
      const entered = Promise.withResolvers(), resume = Promise.withResolvers();
      PluginService.prototype.prepareInvocation = function (...args) {
        if (args[4] !== 'state.fixture_pause') return prepare.apply(this, args);
        const checkActive = args[6];
        return async () => {
          dispatches++;
          entered.resolve();
          await resume.promise;
          if (change === 'epoch') {
            checkActive();
            this.store.db.prepare("INSERT INTO app_state(key,value) VALUES('late-fixture','bad')").run();
          }
          return true;
        };
      };
      const run = { ...pluginRequest, operationId: crypto.randomUUID(), method: 'state.fixture_pause' };
      const receipt = rpc('command', { request: run }, active);
      await Promise.race([entered.promise, receipt.then(result => { throw new Error(`did not reach dispatch: ${JSON.stringify(result)}`); })]);
      if (change === 'epoch') rotate();
      else {
        const credential = change === 'cookie' ? { cookie: active.cookie } : { authorization: active.authorization };
        assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: credential })).statusCode, 200);
        // The same headers now select the fallback bearer, but the in-flight call pinned the cookie.
        if (change === 'cookie') assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: active })).json().user.id, owner);
      }
      const beforeResume = snapshot();
      resume.resolve();
      const result = await receipt;
      assert.equal(result.ok, false, `stale ${change} continuation published a receipt`);
      assert.equal(result.error.details?.code ?? result.error.code, change === 'epoch' ? 'records_generation_changed' : 'client/unauthenticated');
      assert.deepEqual(snapshot(), beforeResume, 'stale continuation did not write bytes or touch its receipt');
      assert.deepEqual(await take('receipt', { operationId: run.operationId }, anotherSession), { status: 'uncertain', code: 'interrupted' });
    }
    assert.equal(dispatches, 3);
    PluginService.prototype.prepareInvocation = prepare;
    const active = await login();
    const state = await take('read', { request: { kind: 'plugin', ...pluginRequest, method: 'state.read' } }, active);
    request.args.expected = state.value.content;
    request.args.revision = state.value.revision;
    SystemFiles.prototype.flush = function (operation, ...args) {
      if (operation?.id === request.operationId) throw new Error('injected_after_sql_commit');
      return flush.call(this, operation, ...args);
    };
    await reject('command', { request }, active, 'client/uncertain');
    SystemFiles.prototype.flush = flush;
    const intent = store.db.prepare('SELECT id FROM system_file_intents WHERE owner_id=? AND operation_id=?').get(owner, request.operationId);
    assert.ok(intent);
    const withPending = snapshot();
    assert.equal((await take('receipt', { operationId: request.operationId }, active)).code, 'file_intent_pending');
    await reject('command', { request }, active, 'client/uncertain');
    const detail = await take('fileIntent', intent, active);
    assert.equal(detail.status, 'pending');
    assert.deepEqual(snapshot(), withPending);
    await take('resolveFileIntent', { ...intent, observed: detail.current, action: 'retry' }, active);
    const completed = await take('receipt', { operationId: request.operationId }, active);
    assert.equal(completed.status, 'completed');
    assert.deepEqual(await take('command', { request }, active), completed.value);
  } finally {
    PluginService.prototype.prepareInvocation = prepare;
    SystemFiles.prototype.flush = flush;
  }
  assert.ok(fs.existsSync(systemRoot));
  console.log('PASS Remote account/epoch fences, late handler and receipt fences, read-only receipt lookup and explicit CAS recovery');
});
