/** Preferences use an in-page journal. Resource and executor history have independent fixtures. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preference-commands-'));
const dbPath = path.join(directory, 'db.sqlite');
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory,
  FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'bootstrap-secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const app = buildServer({ dbPath });
const fixture = `
import { startCloud } from '/src/cloud/sync.ts';
import { db } from '/src/store/db.ts';
import { useSettings } from '/src/store/settings.ts';
import { discardPreferenceIntent, flushPreferences, inspectPreferenceCommand, usePreferenceSaveStatus } from '/src/cloud/preferences.ts';
import { checkOriginalBrowserReceipt, readBrowserDraftArchive } from '/src/cloud/browser-storage.ts';
await startCloud(window.account.id, { epoch: window.account.epoch });
const meta = db.table('_cloudMeta');
window.probe = {
  set: value => useSettings.getState().update({ userName: value }),
  value: () => useSettings.getState().userName,
  pending: () => usePreferenceSaveStatus.getState().pending,
  flush: flushPreferences,
  disk: () => meta.where('id').startsWith('preferences-').toArray(),
  seed: command => meta.put({ id: 'preferences-command:' + command.operationId, value: command }),
  inspect: inspectPreferenceCommand,
  receipt: checkOriginalBrowserReceipt,
  async discard(id) { discardPreferenceIntent(await inspectPreferenceCommand(id)); },
  archive: async () => (await readBrowserDraftArchive()).value,
};
document.body.dataset.ready = 'yes';`;
let web, browser, context, store;
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  web = await createServer({ root: path.resolve('apps/web'), cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'preference-fixture', resolveId: id => id === '/__pref.js' ? '\0preference-fixture' : undefined,
      load: id => id === '\0preference-fixture' ? fixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => {
        if (req.url !== '/__pref') return next();
        res.setHeader('Content-Type', 'text/html'); res.end('<body><script type="module" src="/__pref.js"></script></body>');
      }); },
    }], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true } } } });
  await web.listen();
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  if (process.env.BROWSER === 'webkit') context = await webkit.launchPersistentContext(path.join(directory, 'webkit'), { headless: true });
  else { browser = await chromium.launch(); context = await browser.newContext(); }
  const password = 'preference-fixture-password-123';
  assert.equal((await context.request.post(`${origin}/api/v1/bootstrap/initialize`, {
    headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: password },
  })).status(), 201);
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password } });
  assert.equal(login.status(), 200);
  const { user: { id }, epoch } = await login.json();
  await context.addInitScript(account => { window.account = account; }, { id, epoch });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const writes = [];
  const mutation = '**/api/clientRuntime/setPreferences';
  page.on('request', request => { if (request.url().endsWith('/api/clientRuntime/setPreferences')) writes.push(request.postDataJSON()); });
  const ready = async () => { await page.goto(`${origin}/__pref`); await page.locator('body[data-ready=yes]').waitFor(); };
  const pending = () => page.evaluate(() => probe.pending());
  const settled = () => page.waitForFunction(() => probe.pending().length === 0);
  store = new DatabaseStore(dbPath);
  const records = new CloudRecords(store);
  const stored = () => records.get(id, 'preferences', 'userName')?.value;
  const committed = nonce => store.db.prepare('SELECT count(*) n FROM client_commands WHERE owner_id=? AND operation_id=?').get(id, nonce).n;
  await ready();

  await page.route(mutation, async route => {
    const response = await route.fetch(); assert.equal(response.status(), 200);
    await route.abort('connectionreset');
  });
  await page.evaluate(() => probe.set('lost response'));
  await page.waitForFunction(() => probe.pending()[0]?.error);
  const [lost] = await pending();
  assert.equal((await page.evaluate(id => probe.inspect(id), lost.operationId)).receipt.status, 'completed');
  await page.unroute(mutation);
  await page.evaluate(() => probe.flush());
  await settled();
  assert.equal(writes.length, 1, 'confirmation queries the original receipt without dispatch');
  assert.equal(committed(lost.operationId), 1);
  assert.equal(stored(), 'lost response');

  await page.route(mutation, route => route.abort('failed'));
  await page.evaluate(() => probe.set('page-only draft'));
  await page.waitForFunction(() => probe.pending()[0]?.error);
  const [unsent] = await pending();
  assert.equal(await page.evaluate(() => probe.value()), 'page-only draft');
  assert.equal((await page.evaluate(() => probe.archive())).preferences[0].request.changes[0].value, 'page-only draft');
  assert.deepEqual(await page.evaluate(() => probe.disk()), []);
  const old = { ...unsent, operationId: 'historical-same-generation', request: { ...unsent.request, operationId: 'historical-same-generation' } };
  await page.evaluate(command => probe.seed(command), old);
  await page.unroute(mutation);
  const before = writes.length;
  await ready(); await page.evaluate(() => probe.flush());
  assert.equal(writes.length, before);
  assert.equal(await page.evaluate(() => probe.value()), 'lost response');
  assert.deepEqual(await pending(), []);
  assert.equal(committed(unsent.operationId), 0);
  assert.equal((await page.evaluate(id => probe.inspect(id), old.operationId)).receipt.status, 'missing');
  const checkedResponse = page.waitForResponse(response => response.url().includes('/cloud/original-receipts/'));
  assert.equal(await page.evaluate(id => probe.receipt(id), old.operationId), 'missing');
  const checked = await checkedResponse;
  assert.equal(checked.request().method(), 'GET');
  assert.equal(checked.headers()['cache-control'], 'private, no-store');
  assert.equal(await page.evaluate(id => probe.receipt(id), unsent.operationId), 'notRecorded');
  assert.deepEqual((await page.evaluate(() => probe.archive())).preferenceHistory, [old.request]);
  await assert.rejects(page.evaluate(id => probe.discard(id), old.operationId), /client_account_changed/);
  assert.deepEqual((await page.evaluate(() => probe.disk())).map(row => row.value), [old]);

  let unblock, captured;
  const hold = new Promise(resolve => { unblock = resolve; });
  const sent = new Promise(resolve => { captured = resolve; });
  await page.route(mutation, async route => { captured(); await hold; await route.continue(); });
  await page.evaluate(() => probe.set('conflicting page draft'));
  await sent;
  records.apply(id, [{ id: 'concurrent-fixture-edit', table: 'preferences', key: 'userName', before: records.get(id, 'preferences', 'userName'),
    after: { id: 'userName', value: 'other device' } }]);
  unblock();
  await page.waitForFunction(() => probe.pending()[0]?.state === 'conflict');
  await page.unroute(mutation);
  const [conflict] = await pending();
  assert.equal(conflict.request.changes[0].expected, 'lost response');
  assert.equal(stored(), 'other device');
  const beforeDiscard = writes.length;
  await page.evaluate(id => probe.discard(id), conflict.operationId);
  assert.equal(writes.length, beforeDiscard, 'discard cannot create a successor');
  await page.waitForFunction(() => probe.value() === 'other device');
  await page.evaluate(() => probe.set('fresh page edit'));
  await settled();
  assert.equal(stored(), 'fresh page edit');
  assert.equal((await page.evaluate(() => probe.disk())).length, 1);
  const receiptUrl = `${origin}/api/v1/cloud/original-receipts/${lost.operationId}?kind=command`;
  assert.deepEqual(await (await context.request.get(receiptUrl)).json(), { status: 'confirmed' });
  assert.equal((await app.inject({ method: 'GET', url: new URL(receiptUrl).pathname + '?kind=command' })).statusCode, 401);
  assert.deepEqual(errors, []);
  console.log('PASS preference CAS, receipt-only lost response, memory-only new edits, and unchanged historical originals');
} finally {
  await context?.close(); await browser?.close(); await web?.close(); store?.close(); await app.close();
}
