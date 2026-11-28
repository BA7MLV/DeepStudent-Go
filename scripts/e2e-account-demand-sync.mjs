/** Real startCloud/API/IDB. Isolated fixture, no model/external requests. */
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'account-demand-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite'), fetch: async () => { throw new Error('external_fetch_forbidden'); } });
const evidence = { browser: process.env.BROWSER ?? 'chromium', checks: [], requests: [], errors: [], leaks: [], globalReads: [] };
let browser, web, store;
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import '/src/i18n/index.ts';
import {startCloud,flushCloud,readRecordKeys,useCloudSync} from '/src/cloud/sync.ts';
import {db} from '/src/store/db.ts';import {cloud} from '/src/cloud/state.ts';
import {serverRuntime} from '/src/client/bootstrap.ts';import {loadCollection} from '/src/client/collections.ts';
import {markCloudApply} from '/src/cloud/cache.ts';
import {submitLearning,learningEdit,drainLearning,readActiveLearningCommands} from '/src/client/learning.ts';
import {invalidateAccountLifetime} from '/src/client/account-lifecycle.ts';
import React from 'react';import {createRoot} from 'react-dom/client';
import {useCourseCollection} from '/src/components/useCourseCollection.tsx';
await startCloud(window.owner, { epoch: window.epoch }); const runtime=await serverRuntime(window.owner);
let viewRoot;function View(){const scope=useCourseCollection('cards','course');return React.createElement('section',null,
  React.createElement('output',{id:'view-state','data-ready':String(scope.ready)},String(scope.rows.length)),
  scope.error&&React.createElement('button',{id:'view-retry','data-error':scope.error,onClick:scope.reload},'retry'));}
window.probe={flush:flushCloud,rows:()=>loadCollection('cards','course'),read:keys=>readRecordKeys('cards',keys),
  openView:()=>{const target=document.createElement('div');document.body.append(target);viewRoot=createRoot(target);viewRoot.render(React.createElement(View));},
  counts:async()=>({chats:await db.chats.count(),cards:await db.cards.count(),segments:await db.segments.count()}),
   commands:()=>readActiveLearningCommands(),history:()=>db.table('_learningCommands').toArray(),meta:key=>db.table('_cloudMeta').get(key),
   submit:(id,status)=>submitLearning([learningEdit({kind:'reviewCard',courseId:'course',cardId:1,expected:status,status:status===0?1:0})],['card:1'],id),
  drain:drainLearning,head:()=>runtime.read({kind:'recordHead'}),revision:()=>useCloudSync.getState().recordsRevision,
  seedProjection:async()=>{await db.transaction('rw',db.cards,async()=>{markCloudApply();await db.cards.put({id:1,q:'STALE PROJECTION',videoId:'course'});});
    await db.table('_cloudMeta').bulkPut([{id:'records-epoch',value:'old-disk-generation'},{id:'cursor',value:17},{id:'revision:cards:1',value:999999}]);},
  legacyCard:()=>db.cards.get(1),
  putEvidence:()=>db.table('_cloudMeta').put({id:'private-draft-evidence',value:'ORIGINAL_USER_INTENT'}),
   legacyReceipt:async()=>{const original=readActiveLearningCommands()[0];const legacy={...structuredClone(original),operationId:'legacy-unversioned-receipt',state:'confirmed'};delete legacy.sequence;delete legacy.receipt.epoch;await db.table('_learningCommands').add(legacy);},
  invalidate:()=>{invalidateAccountLifetime();cloud.enabled=false;cloud.userId='';},diagnostics:()=>runtime.diagnostics()};
document.body.dataset.ready='yes';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'account-demand', resolveId: id => id === '/__account-demand.js' ? '\0account-demand' : undefined,
      load: id => id === '\0account-demand' ? fixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url !== '/__account-demand') return next(); res.setHeader('content-type', 'text/html'); res.end('<body><script type="module" src="/__account-demand.js"></script></body>'); }); } }],
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen(); const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await (evidence.browser === 'webkit' ? webkit : chromium).launch({ headless: true });
  const context = await browser.newContext();
  const password = 'account-demand-password-123';
  await context.request.post(origin + '/api/v1/bootstrap/initialize', { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: password } });
  const login = await context.request.post(origin + '/api/v1/auth/password/login', { data: { password } });
  const { user: { id: owner }, epoch } = await login.json();
  store = new DatabaseStore(path.join(directory, 'db.sqlite'), path.join(directory, 'files/system-files'));
  const records = new CloudRecords(store);
  const put = (table, key, value) => records.apply(owner, [{ id: crypto.randomUUID(), table, key, before: records.get(owner, table, key), after: value,
    baseRevision: store.db.prepare('SELECT revision FROM cloud_records WHERE owner_id=? AND table_name=? AND record_key=?').get(owner, table, JSON.stringify(key))?.revision }]);
  const card = (id, q = `Card ${id}`) => ({ id, videoId: 'course', q, a: 'Answer', time: id, status: 0, createdAt: id });
  store.transaction(() => {
    put('videos', 'course', { id: 'course', name: 'Course', status: 'transcribed' });
    for (let id = 1; id <= 121; id++) put('cards', id, card(id));
    for (let id = 1; id <= 10000; id++) put('chats', id, { id, sessionId: 999, role: 'user', content: 'UNOPENED_PRIVATE_BODY'.repeat(50), createdAt: id });
  });
  await context.addInitScript(({ owner, epoch }) => { window.owner = owner; window.epoch = epoch; window.unhandled = []; addEventListener('unhandledrejection', event => window.unhandled.push(String(event.reason))); }, { owner, epoch });
  const page = await context.newPage(); page.setDefaultTimeout(45000);
  let rejectKeys = false, rejectCollections = false;
  await page.route('**/api/**', async route => {
    const request = route.request(), body = request.postData() ?? '';
    if (/recordsPage|watchRecords/.test(request.url()) || body.includes('"kind":"records"')) { evidence.globalReads.push(request.url()); return route.abort(); }
    if (rejectKeys && body.includes('"kind":"recordKeys"')) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"injected_projection_outage"}' });
    if (rejectCollections && body.includes('"kind":"collectionPage"')) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"injected_collection_outage"}' });
    return route.continue();
  });
  page.on('pageerror', error => evidence.errors.push(error.message));
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) evidence.requests.push({ path: new URL(request.url()).pathname, body: request.postData() }); });
  page.on('response', async response => { if (response.url().includes('/api/')) { try { if ((await response.text()).includes('UNOPENED_PRIVATE_BODY')) evidence.leaks.push(response.url()); } catch {} } });
  page.on('websocket', socket => {
    socket.on('framesent', frame => { if (/watchRecords|"kind":"records"/.test(String(frame.payload))) evidence.globalReads.push(String(frame.payload).slice(0, 200)); });
    socket.on('framereceived', frame => { if (String(frame.payload).includes('UNOPENED_PRIVATE_BODY')) evidence.leaks.push('WS'); });
  });
  await page.goto(origin + '/__account-demand'); await page.locator('body[data-ready="yes"]').waitFor({ timeout: 90000 });
  assert.deepEqual(await page.evaluate(() => probe.counts()), { chats: 0, cards: 0, segments: 0 });
  await page.evaluate(() => probe.flush());
  assert.deepEqual(await page.evaluate(() => probe.counts()), { chats: 0, cards: 0, segments: 0 });
  evidence.checks.push('real cold startCloud + explicit flushCloud transfer zero business rows despite 10k unrelated messages');

  assert.equal(await page.evaluate(async () => (await probe.rows()).length), 121);
  assert.equal(await page.evaluate(async () => (await probe.counts()).cards), 0);
  await page.evaluate(() => probe.openView());
  await page.waitForFunction(() => document.querySelector('#view-state')?.dataset.ready==='true' && document.querySelector('#view-state')?.textContent==='121');
  put('cards', 121, { ...card(121), q: 'x'.repeat(17 * 1024 * 1024) });
  await page.locator('#view-retry').waitFor();
  assert.equal(await page.locator('#view-state').textContent(), '121');
  assert.equal(await page.locator('#view-state').getAttribute('data-ready'), 'false');
  rejectCollections = true;
  put('cards', 121, card(121));
  await page.waitForFunction(() => /503|injected_collection_outage/.test(document.querySelector('#view-retry')?.dataset.error??''));
  rejectCollections = false;
  await page.locator('#view-retry').click();
  await page.waitForFunction(() => document.querySelector('#view-state')?.dataset.ready==='true');
  evidence.checks.push('real React scope hook fails visibly on oversized collection, retains previous complete rows as not-ready, and explicit retry recovers');

  // Delay the already-produced HTTP body, not the server operation. A later
  // exact publisher must not be undone by that stale snapshot arriving last.
  async function holdExact(key, change) {
    let capture, release;
    const captured = new Promise(resolve => { capture = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let once = true;
    const delay = async route => {
      const request = route.request().postDataJSON()?.payload?.args?.request;
      if (once && request?.kind === 'recordKeys' && request.keys.some(item => item.key === key)) {
        once = false;
        const response = await route.fetch(); capture(); await gate; return route.fulfill({ response });
      }
      return route.fallback();
    };
    await page.route('**/api/clientRuntime/read', delay);
    const pending = page.evaluate(key => probe.read([key]).then(() => 'WRONGLY_PUBLISHED', error => error.message), key);
    try {
      await Promise.race([captured, pending.then(result => { throw new Error(`point response was not delayed: ${result}`); })]);
      await change();
    }
    finally { release(); }
    const result = await pending;
    await page.unroute('**/api/clientRuntime/read', delay);
    assert.match(result, /collection_snapshot_changed/);
  }
  await holdExact(3, async () => {
    put('cards', 3, null);
    assert.equal(await page.evaluate(async () => (await probe.read([3]))[0]), undefined);
  });
  // Revision zero can't prove a deletion if the server head changed during the
  // request. This uses a different collection to avoid perturbing the UI scope.
  await holdExact(999, async () => { put('cards', 999, { ...card(999), videoId: 'different-course' }); });
  assert.equal(await page.evaluate(async () => (await probe.read([999]))[0].q), 'Card 999');
  evidence.checks.push('late exact response cannot resurrect a durable tombstone; a changed head rejects delayed physical absence');
  await page.evaluate(() => probe.seedProjection());
  assert.equal(await page.evaluate(async () => (await probe.read([1]))[0].q), 'Card 1');
  assert.equal(await page.evaluate(async () => (await probe.legacyCard()).q), 'STALE PROJECTION');
   const operation = crypto.randomUUID();
   rejectKeys = true; assert.match(await page.evaluate(id => probe.submit(id, 0).catch(String), operation), /503|injected_projection_outage/);
  assert.equal((await page.evaluate(() => probe.commands()))[0].state, 'confirmed');
  rejectKeys = false; await page.evaluate(() => probe.drain());
  assert.equal((await page.evaluate(() => probe.commands())).length, 0);
  assert.equal(records.get(owner, 'cards', 1).status, 1);
   assert.deepEqual(await page.evaluate(() => probe.history()), []);
   assert.equal((await page.evaluate(() => probe.counts())).cards, 1);
   evidence.checks.push('explicit 121-row collection walk stays out of IDB; failed receipt read retains the page original, then retires it without writing a journal or a projection');

  await page.evaluate(() => probe.putEvidence());
   const oldOperation = crypto.randomUUID();
   rejectKeys = true; await page.evaluate(id => probe.submit(id, 1).catch(String), oldOperation); rejectKeys = false;
  const oldEpoch = (await page.evaluate(() => probe.head())).value.epoch;
  store.db.prepare('UPDATE app_state SET value=? WHERE key=?').run('account-demand-reset', 'records-epoch');
  await page.evaluate(() => probe.flush());
  assert.notEqual((await page.evaluate(() => probe.head())).value.epoch, oldEpoch);
  assert.equal((await page.evaluate(() => probe.commands()))[0].state, 'conflict');
  assert.equal((await page.evaluate(() => probe.meta('private-draft-evidence'))).value, 'ORIGINAL_USER_INTENT');
  assert.deepEqual(await page.evaluate(() => probe.counts()), { chats: 0, cards: 1, segments: 0 });
  assert.equal((await page.evaluate(() => probe.meta('records-epoch'))).value, 'old-disk-generation');
  assert.equal((await page.evaluate(() => probe.meta('cursor'))).value, 17);
  assert.equal((await page.evaluate(() => probe.meta('revision:cards:1'))).value, 999999);
  assert.equal(await page.evaluate(async () => (await probe.read([1]))[0].status), 0);
   await page.evaluate(() => probe.legacyReceipt());
   const history = await page.evaluate(() => probe.history());
   assert.equal(history.length, 1); assert.equal(history[0].state, 'confirmed');
   await page.evaluate(() => probe.drain());
   assert.equal((await page.evaluate(() => probe.commands())).length, 1);
   assert.deepEqual(await page.evaluate(() => probe.history()), history);
  await page.evaluate(() => probe.read([2]));
  store.db.prepare("DELETE FROM cloud_records WHERE owner_id=? AND table_name='cards' AND record_key='2'").run(owner);
  assert.equal(await page.evaluate(async () => (await probe.read([2]))[0] === undefined), true);
  evidence.checks.push('physical missing key returns absence behind unchanged-head/publication barriers');
  evidence.checks.push('epoch reset fences server reads, preserves historical projection/metadata and old confirmed intent as conflict; new exact read recovers');

  await context.setOffline(true); await context.setOffline(false);
  await page.evaluate(() => probe.flush());
  assert.equal(await page.evaluate(async () => (await probe.counts()).chats), 0);
  const logout = await context.request.post(origin + '/api/v1/auth/logout'); assert.equal(logout.ok(), true);
  await page.evaluate(() => probe.invalidate());
  await page.waitForFunction(() => probe.diagnostics().models.every(model => model.refs === 0 && !model.active));
  await page.waitForFunction(() => document.querySelector('#view-state')?.textContent==='0');
   assert.equal((await page.evaluate(() => probe.commands())).length, 0);
   assert.deepEqual(await page.evaluate(() => probe.history()), history);
  assert.deepEqual(await page.evaluate(() => window.unhandled), []);
  assert.deepEqual(evidence.errors, []); assert.deepEqual(evidence.leaks, []); assert.deepEqual(evidence.globalReads, []);
  evidence.checks.push('offline/online explicit recovery transfers no unused bodies; authenticated logout + lifetime invalidation releases observations without deleting journal');

  // A fresh browser context with actual auth, but no browser storage access.
  // Install before module execution so attempted reads/writes can't be hidden
  // by error handling or a database that happened to have been opened earlier.
  assert.equal((await context.request.post(origin + '/api/v1/auth/password/login', { data: { password } })).ok(), true);
  const denied = await browser.newContext({ storageState: await context.storageState() });
  await denied.addInitScript(({ owner, epoch }) => {
    Object.assign(window, { owner, epoch, storageAttempts: [] });
    const reject = name => () => { window.storageAttempts.push(name); throw new DOMException('fixture storage disabled', 'SecurityError'); };
    IDBFactory.prototype.open = reject('indexedDB.open');
    for (const method of ['put', 'add', 'delete', 'clear']) IDBObjectStore.prototype[method] = reject(`IDBObjectStore.${method}`);
    Storage.prototype.setItem = reject('Storage.setItem');
    CacheStorage.prototype.open = reject('CacheStorage.open');
    if (navigator.storage?.getDirectory) navigator.storage.getDirectory = reject('storage.getDirectory');
  }, { owner, epoch: 'account-demand-reset' });
  const cold = await denied.newPage();
  await cold.goto(origin + '/__account-demand'); await cold.locator('body[data-ready="yes"]').waitFor({ timeout: 90000 });
  assert.deepEqual(await cold.evaluate(async () => {
    await probe.flush();
    const exact = await probe.read([1, 2, 1]);
    return { head: (await probe.head()).value.epoch, ids: exact.map(row => row?.id ?? null), rows: (await probe.rows()).length, storage: window.storageAttempts };
  }), { head: 'account-demand-reset', ids: [1, null, 1], rows: 119, storage: [] });
  await cold.evaluate(() => probe.openView());
  await cold.waitForFunction(() => document.querySelector('#view-state')?.dataset.ready === 'true');
  assert.deepEqual(await cold.evaluate(() => window.storageAttempts), []);
  await denied.close();
  evidence.checks.push('authenticated startup, head, exact keys, complete collection and scoped observer succeed without attempting browser persistence');
  fs.writeFileSync(path.join(directory, 'evidence.json'), JSON.stringify({ ...evidence, passed: true }, null, 2));
  console.log(`PASS account demand ${evidence.browser}: ${directory}`, evidence.checks);
} catch (error) { fs.writeFileSync(path.join(directory, 'failure.json'), JSON.stringify({ ...evidence, error: String(error) }, null, 2)); throw error; }
finally { await browser?.close(); await web?.close(); store?.close(); await app.close(); }
