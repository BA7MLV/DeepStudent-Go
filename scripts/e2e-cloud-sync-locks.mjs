import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { waitForProbe } from './fixtures/wait-for-probe.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-locks-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory,
  FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'bootstrap-secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite') });
let web, browser, store;
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import { startCloud, flushCloud, readRecordKeys } from '/src/cloud/sync.ts';
import { db } from '/src/store/db.ts';
import { accountLifecycle } from '/src/client/account-lifecycle.ts';
import { queueLearning, learningEdit, readActiveLearningCommands, resolveLearningCommand } from '/src/client/learning.ts';
await startCloud(window.fixtureOwner, { epoch: window.fixtureEpoch });
window.probe = { results: {}, flush(name, background = false) {
   void flushCloud(background).then(() => this.results[name] = 'done', error => this.results[name] = error.message);
  }, edit: () => queueLearning([learningEdit({kind:'studyTime',date:'2026-11-03',seconds:60,updatedAt:Date.now()})], ['study:2026-11-03']),
  send: id => resolveLearningCommand(accountLifecycle.current(), id, 'retry'),
  pending: () => readActiveLearningCommands().map(row=>row.operationId),
  value: async () => (await readRecordKeys('studyDays',['2026-11-03']))[0],
  disk: () => Promise.all([db.table('_learningCommands').count(), db.studyDays.count()]) };
document.body.dataset.ready = 'true';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'production-sync-lock-fixture',
      resolveId: id => id === '/__sync-entry.js' ? '\0sync-lock-fixture' : undefined,
      load: id => id === '\0sync-lock-fixture' ? fixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => {
        if (!['/__sync', '/__holder'].includes(req.url)) return next();
        res.setHeader('Content-Type', 'text/html');
        res.end(req.url === '/__sync' ? '<script type="module" src="/__sync-entry.js"></script>' : '<p>Lock holder</p>');
      }); },
    }], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen();
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  assert.equal((await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: 'sync-lock-password-123' } })).status(), 201);
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password: 'sync-lock-password-123' } });
  assert.equal(login.status(), 200);
  const { user: { id: owner }, epoch } = await login.json();
  store = new DatabaseStore(path.join(directory, 'db.sqlite'), path.join(directory, 'files/system-files'));
  await context.addInitScript(({ owner, epoch }) => { window.fixtureOwner = owner; window.fixtureEpoch = epoch; }, { owner, epoch });
  const page = await context.newPage(), holder = await context.newPage(), errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/clientRuntime/recordsPage') requests.push('mirror');
    if (pathname === '/api/clientRuntime/read' && request.postData()?.includes('recordHead')) requests.push('head');
    if (pathname === '/api/clientRuntime/editLearning') requests.push('commit');
    if (pathname === '/api/v1/cloud/records') requests.push(`legacy:${request.method()}`);
  });
  await page.goto(`${origin}/__sync`);
  await page.locator('body[data-ready="true"]').waitFor({ timeout: 30000 });
  await page.evaluate(() => probe.flush('settled'));
  await page.waitForFunction(() => probe.results.settled === 'done');
  await holder.goto(`${origin}/__holder`);
  await holder.evaluate(owner => {
    void navigator.locks.request(`cloud-sync:${owner}`, async () => {
      window.held = true;
      await new Promise(resolve => { window.release = resolve; });
    });
  }, owner);
  await holder.waitForFunction(() => window.held);
  requests.length = 0;
  await page.evaluate(() => probe.flush('idleBackground', true));
  await page.waitForFunction(() => probe.results.idleBackground === 'done');
  assert.equal((await page.evaluate(() => navigator.locks.query())).pending.length, 0, 'idle maintenance never queues');
  const edit = await page.evaluate(() => probe.edit());
  await page.waitForTimeout(3500);
  assert.equal((await page.evaluate(() => navigator.locks.query())).pending.length, 0, 'an unsubmitted edit is not a background writer');
  assert.deepEqual(await page.evaluate(() => probe.pending()), [edit]);
  assert.deepEqual(requests, [], 'no sync network work without the lock');
  await page.evaluate(() => { probe.flush('skipped', true); probe.flush('explicit'); });
   await waitForProbe(page, async () => (await navigator.locks.query()).pending.length === 1);
  assert.equal(await page.evaluate(() => probe.results.explicit), undefined, 'explicit flush waits for ownership');
  await holder.evaluate(() => window.release());
  await page.waitForFunction(() => probe.results.explicit === 'done');
  assert.deepEqual(await page.evaluate(() => probe.pending()), [edit], 'an explicit sync is not consent to send a staged edit');
  assert.deepEqual([...new Set(requests)], ['head']);
  await page.evaluate(id => probe.send(id), edit);
  assert.deepEqual(await page.evaluate(() => probe.pending()), []);
  assert.equal(requests.filter(item => item === 'commit').length, 1);
  // Joining a skipped attempt with no unresolved work still validates the head.
  await holder.evaluate(owner => {
    window.held = false;
    void navigator.locks.request(`cloud-sync:${owner}`, async () => {
      window.held = true;
      await new Promise(resolve => { window.release = resolve; });
    });
  }, owner);
  await holder.waitForFunction(() => window.held);
  requests.length = 0;
  await page.evaluate(() => { probe.flush('emptyBackground', true); probe.flush('emptyExplicit'); });
   await waitForProbe(page, async () => (await navigator.locks.query()).pending.length === 1);
  assert.equal(await page.evaluate(() => probe.results.emptyExplicit), undefined);
  await holder.evaluate(() => window.release());
  await page.waitForFunction(() => probe.results.emptyExplicit === 'done');
  assert.deepEqual([...new Set(requests)], ['head'], 'explicit flush cannot mistake skipped maintenance for a baseline');
  const records = new CloudRecords(store);
  const before = records.get(owner, 'studyDays', '2026-11-03');
  assert.equal(before.seconds, 60);
  records.apply(owner, [{ id: 'external-learning-update', table: 'studyDays', key: '2026-11-03', before, after: { date: '2026-11-03', seconds: 180 } }]);
  await waitForProbe(page, async () => (await probe.value())?.seconds === 180);
  assert.deepEqual(await page.evaluate(() => probe.disk()), [0, 0], 'record fetch and submit never populate a disk journal or projection');
  await page.waitForTimeout(500);
  requests.length = 0;
  await page.waitForTimeout(60000);
  assert.deepEqual(requests, [], '60 seconds of production sync idle has zero record unary requests');
  assert.deepEqual(errors, []);
  console.log('PASS: cross-tab sync lock skips quietly, joined explicit sync validates record head only, and only the selected action commits');
 } finally { await browser?.close(); await web?.close(); store?.close(); await app.close(); }
