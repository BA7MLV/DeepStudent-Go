import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-model-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const { CloudConfiguration } = await import('../apps/api/src/cloud/config.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite') });
let web, browser, store;
const documentRequests = [];
const diagnostic = process.env.SESSION_RELOAD_DIAGNOSTIC === '1';
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { startCloud } from '/src/cloud/sync.ts';
import { useCourseChat } from '/src/store/courseChat.ts';
import CloudActivity from '/src/cloud/Activity.tsx';
import { serverRuntime, disposeServerRuntime } from '/src/client/bootstrap.ts';
import { checkOriginalBrowserReceipt, readBrowserDraftArchive } from '/src/cloud/browser-storage.ts';
import { submitCloudTask, retryPendingTaskCommand, usePendingTaskCommands } from '/src/cloud/tasks.ts';
import { newTaskOperation } from '/src/client/task-command-lifetime.ts';
import { readPageOriginals } from '/src/client/page-originals.ts';
import { accountLifecycle } from '/src/client/account-lifecycle.ts';
window.addEventListener('pagehide', () => console.log('lifecycle:pagehide-before-runtime'), { capture: true });
await startCloud(window.owner, { epoch: window.epoch });
const runtime = await serverRuntime(window.owner);
const dispose = runtime.dispose;
runtime.dispose = () => { console.log('lifecycle:runtime-dispose-enter'); const result = dispose(); console.log('lifecycle:runtime-dispose-return'); return result.finally(() => console.log('lifecycle:runtime-dispose-done')); };
await useCourseChat.getState().bootstrap();
await useCourseChat.getState().loadSession(900001);
window.probe = { state: () => useCourseChat.getState(), load: id => useCourseChat.getState().loadSession(id), invalidate: disposeServerRuntime,
  older: () => useCourseChat.getState().loadOlder(), diagnostics: async () => (await serverRuntime(window.owner)).diagnostics(),
  sessionDiagnostics: async id => (await serverRuntime(window.owner)).session(id).diagnostics(),
    retry: retryPendingTaskCommand, pending: () => usePendingTaskCommands.getState().commands,
     drafts: async () => (await readBrowserDraftArchive()).value.originals,
     pageOriginals: () => readPageOriginals(accountLifecycle.current()),
     receipt: checkOriginalBrowserReceipt,
    newOperation: () => newTaskOperation('direct'),
    submit: (operationId, input = {}) => submitCloudTask('chat', 'session:900001', { sessionId: 900001, text: 'retained lost-response draft', ...input }, operationId) };
function Conversation() { const messages = useCourseChat(s => s.messages); return React.createElement('pre', { id: 'messages' }, JSON.stringify(messages)); }
createRoot(document.getElementById('root')).render(React.createElement(React.StrictMode, null, React.createElement(CloudActivity), React.createElement(Conversation)));
document.body.dataset.ready = 'yes';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'production-session-fixture', resolveId: id => id === '/__session-entry.js' ? '\0session-fixture' : undefined,
      load: id => id === '\0session-fixture' ? fixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url !== '/__session') return next(); documentRequests.push({ at: Date.now(), url: req.url }); res.setHeader('content-type', 'text/html'); res.end('<div id="root"></div><script type="module" src="/__session-entry.js"></script>'); }); } }],
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen();
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true, ...(process.env.SESSION_BROWSER_CHANNEL ? { channel: process.env.SESSION_BROWSER_CHANNEL } : {}), ...(diagnostic ? { args: [`--js-flags=--prof --logfile=${directory}/v8.log`] } : {}) });
  const context = await browser.newContext();
  assert.equal((await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: 'session-model-password-123' } })).status(), 201);
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password: 'session-model-password-123' } });
  const { user: { id: owner }, epoch } = await login.json();
  store = new DatabaseStore(path.join(directory, 'db.sqlite'), path.join(directory, 'files/system-files'));
  const records = new CloudRecords(store);
  // Admission now freezes a server model. A worker-disabled fixture still needs
  // a valid server-only model configuration; it never executes this transport.
  const configuration = new CloudConfiguration(store, directory);
  configuration.save(owner, { ...configuration.get(owner), providers: [{ id: 'fixture', name: 'Offline fixture', protocol: 'openai-chat', baseUrl: 'https://model.invalid/v1', apiKey: 'free-only', serves: ['chat'], catalogId: '' }], llmModel: { providerId: 'fixture', model: 'fixture' } });
  records.apply(owner, [900001, 900002].map(id => ({ id: `session-${id}`, table: 'chatSessions', key: id, before: null, after: { id, title: `Session ${id}`, createdAt: id } })));
  records.apply(owner, Array.from({ length: 65 }, (_, index) => ({ id: `session-row-${index}`, table: 'chats', key: 910000 + index, before: null,
    after: { id: 910000 + index, sessionId: 900001, role: 'assistant', content: `History ${index}`, createdAt: index } })));
  await context.addInitScript(({ owner, epoch }) => { window.owner = owner; window.epoch = epoch; }, { owner, epoch });
  const page = await context.newPage(), errors = [], requests = [], sockets = [];
  const lifecycle = [];
  page.on('console', message => { if (message.text().startsWith('lifecycle:')) lifecycle.push(message.text()); });
  const inflight = new Map();
  page.on('request', request => inflight.set(request, { url: request.url(), at: Date.now() }));
  page.on('requestfinished', request => inflight.delete(request));
  page.on('requestfailed', request => inflight.delete(request));
  page.on('dialog', dialog => void dialog.accept());
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { const pathname = new URL(request.url()).pathname; if (pathname.startsWith('/api/')) requests.push(pathname); });
  page.on('websocket', socket => { if (new URL(socket.url()).pathname === '/api/remote.mux') sockets.push(socket); });
  await page.goto(`${origin}/__session`);
  await page.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  await page.waitForFunction(() => probe.state().messages.length === 40);
  assert.equal(await page.evaluate(() => probe.state().hasOlder), true);
  await page.evaluate(() => probe.older());
  await page.waitForFunction(() => probe.state().messages.length === 65);
  records.apply(owner, [{ id: 'session-external-row', table: 'chats', key: 920000, before: null, after: { id: 920000, sessionId: 900001, role: 'assistant', content: 'pushed committed answer', createdAt: 70 } }]);
  await page.waitForFunction(() => probe.state().messages.some(message => message.content === 'pushed committed answer'));
  assert.equal(await page.evaluate(() => probe.state().messages.length), 66, 'tail push preserves paginated history');
  const now = new Date().toISOString();
  store.db.prepare("INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,progress,created_at,updated_at) VALUES('session-progress',?,'session-progress','chat','session:900001',?,'running',?,?,?)")
    .run(owner, JSON.stringify({ sessionId: 900001, text: 'remote pending question' }), JSON.stringify({ content: 'typed remote progress' }), now, now);
  await page.waitForFunction(() => probe.state().messages.some(message => message.content === 'typed remote progress' && message.streaming));
  records.apply(owner, [{ id: 'session-progress-committed', table: 'chats', key: 920001, before: null, after: { id: 920001, sessionId: 900001, taskId: 'session-progress', role: 'assistant', content: 'terminal committed answer', createdAt: 80 } }]);
  store.db.prepare("UPDATE cloud_tasks SET status='completed',result=? WHERE id='session-progress'").run(JSON.stringify({ rowId: 920001, content: 'terminal committed answer' }));
  await page.waitForFunction(() => probe.state().messages.filter(message => message.taskId === 'session-progress' && message.role === 'ai').length === 1 && probe.state().messages.some(message => message.content === 'terminal committed answer' && !message.syncPending));
  await page.waitForTimeout(500);
  requests.length = 0;
  await page.waitForTimeout(diagnostic ? 0 : 60000);
  assert.deepEqual(requests, [], 'production ordinary conversation has zero idle API requests');
  const idleRequests = [...requests];
  const socketsBeforeReload = sockets.length;
  assert.equal(sockets.length, 1, 'records/session/tasks share one business socket');
  await page.evaluate(() => probe.load(900002));
  await page.waitForFunction(async () => !(await probe.sessionDiagnostics(900001)).active);
  // The server commits admission, then the response is lost. Recovery must query
  // the durable nonce rather than silently creating a second model invocation.
  await page.route('**/api/clientRuntime/submitTask', async route => { await route.fetch(); await route.abort('failed'); });
   const lostOperation = await page.evaluate(() => probe.newOperation());
   const failedSubmit = await page.evaluate(async id => { try { await probe.submit(id); return false; } catch { return true; } }, lostOperation);
  assert.equal(failedSubmit, true);
  await page.waitForFunction(() => probe.pending().length === 1);
  assert.equal(await page.locator('[data-testid="cloud-activity"] section[data-operation-id]').count(), 0, 'submission failures never create a side recovery card');
   assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, lostOperation).n, 1);
  await page.unroute('**/api/clientRuntime/submitTask');
  assert.equal((await context.request.get(`${origin}/__session`, { timeout: 10000 })).status(), 200, 'fixture server still serves the document before reload');
  const debuggerSession = await context.newCDPSession(page);
  if (process.env.SESSION_DEBUGGER === '1') await debuggerSession.send('Debugger.enable');
  debuggerSession.on('Debugger.paused', event => {
    fs.writeFileSync(path.join(directory, 'reload-stack.json'), JSON.stringify(event, null, 2));
    void debuggerSession.send('Debugger.resume').catch(() => {});
  });
  const stackTimer = setTimeout(() => {
    if (process.env.SESSION_DEBUGGER === '1') void debuggerSession.send('Debugger.pause').catch(() => {});
  }, 8000);
  try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }); }
  catch (error) {
    fs.writeFileSync(path.join(directory, 'reload-failure.json'), JSON.stringify({ lifecycle, documentRequests, inflight: [...inflight.values()], errors, requests, tasks: store.db.prepare('SELECT id,nonce,status FROM cloud_tasks').all() }, null, 2));
    console.error('Reload failure evidence', directory);
    throw error;
  } finally { clearTimeout(stackTimer); void debuggerSession.detach().catch(() => {}); }
  await page.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  assert.equal(await page.evaluate(() => probe.pending().length), 0, 'accepted draft is not loaded as pending on restart');
   assert.ok(await page.evaluate(async id => (await probe.retry(id))?.id, lostOperation), 'original acceptance is still available on demand');
   assert.equal(await page.evaluate(id => probe.receipt(id), lostOperation), 'notRecorded', 'new operation is not a legacy disk record');
   assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, lostOperation).n, 1, 'restart never dispatches a second task');
  // A request lost before admission becomes read-only history after reload.
  await page.route('**/api/clientRuntime/submitTask', route => route.abort('failed'));
   const missingOperation = await page.evaluate(() => probe.newOperation());
   assert.equal(await page.evaluate(async id => { try { await probe.submit(id); return false; } catch { return true; } }, missingOperation), true);
   assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, missingOperation).n, 0);
   assert.ok(await page.evaluate(async id => (await probe.pageOriginals()).some(row => row.kind === 'taskAdmission' && row.input.command.operationId === id), missingOperation));
  await page.unroute('**/api/clientRuntime/submitTask');
  const submissionsBeforeMissingReload = requests.filter(path => path === '/api/clientRuntime/submitTask').length;
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  assert.equal(await page.evaluate(() => probe.pending().length), 0);
  assert.equal(requests.filter(path => path === '/api/clientRuntime/submitTask').length, submissionsBeforeMissingReload, 'missing admission restart must never dispatch');
   assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, missingOperation).n, 0);
   await assert.rejects(page.evaluate(id => probe.retry(id), missingOperation), /task_original_requires_recovery/);
   assert.equal(await page.evaluate(id => probe.receipt(id), missingOperation), 'notRecorded');
   assert.ok(!(await page.evaluate(async id => (await probe.drafts()).some(row => row.command?.operationId === id), missingOperation)));
  assert.equal(requests.filter(path => path === '/api/clientRuntime/submitTask').length, submissionsBeforeMissingReload);
  // A definite admission rejection can be retried with the exact request on
  // the same page after repair; reload does not turn history into pending UI.
   const rejectedOperation = await page.evaluate(() => probe.newOperation());
  const wordRequest = '请你把这个变成 word。';
  assert.equal(await page.evaluate(async ({ operationId, text }) => {
    try { await probe.submit(operationId, { text, modelSelection: { modelRef: { providerId: 'repaired-provider', model: 'fixture' } } }); return false; }
    catch { return true; }
  }, { operationId: rejectedOperation, text: wordRequest }), true);
  assert.equal((await page.evaluate(() => probe.pending()[0])).failure.reason, 'model_provider_not_found');
  assert.equal(await page.locator('[data-testid="cloud-activity"] section[data-operation-id]').count(), 0);
  assert.equal(await page.getByText('Domain request failed', { exact: true }).count(), 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE nonce=?').get(rejectedOperation).n, 0);
  const submissionsBeforeRejectedRetry = requests.filter(path => path === '/api/clientRuntime/submitTask').length;
  assert.equal((await page.evaluate(() => probe.pending()[0])).failure.rejected, true);
  await page.evaluate(operationId => probe.retry(operationId).catch(() => {}), rejectedOperation);
  assert.equal(requests.filter(path => path === '/api/clientRuntime/submitTask').length, submissionsBeforeRejectedRetry + 1, 'same-page retry performs one admission attempt');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE nonce=?').get(rejectedOperation).n, 0);
  const configured = configuration.get(owner);
  configuration.save(owner, { ...configured, providers: [...configured.providers, { ...configured.providers[0], id: 'repaired-provider' }] });
  await page.evaluate(operationId => probe.retry(operationId), rejectedOperation);
  assert.equal(await page.evaluate(() => probe.pending().length), 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE nonce=?').get(rejectedOperation).n, 1);
  const repairedTask = store.db.prepare('SELECT input FROM cloud_tasks WHERE nonce=?').get(rejectedOperation);
  assert.equal(JSON.parse(repairedTask.input).text, wordRequest, 'repair retry retains original Word request');
  const performanceSession = await context.newCDPSession(page);
  await performanceSession.send('Performance.enable');
  const beforeInvalidation = await performanceSession.send('Performance.getMetrics');
  const heartbeat = page.evaluate(() => new Promise(resolve => { probe.invalidate(); setTimeout(() => resolve('event-loop-yielded'), 1000); }));
  let heartbeatTimer;
  try { assert.equal(await Promise.race([heartbeat, new Promise((_, reject) => { heartbeatTimer = setTimeout(() => reject(new Error('runtime_invalidation_starved_event_loop')), 5000); })]), 'event-loop-yielded'); }
  finally { clearTimeout(heartbeatTimer); }
  const afterInvalidation = await performanceSession.send('Performance.getMetrics');
  const metric = (result, name) => result.metrics.find(item => item.name === name)?.value ?? 0;
  const invalidationTaskSeconds = metric(afterInvalidation, 'TaskDuration') - metric(beforeInvalidation, 'TaskDuration');
  assert.ok(invalidationTaskSeconds < 0.5, `invalidated runtime must not burn a full CPU: ${invalidationTaskSeconds}s task time over 1s`);
  await performanceSession.detach();
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(directory, 'evidence.json'), JSON.stringify({ history: 65, idleSeconds: diagnostic ? 0 : 60, idleRequests, socketsBeforeReload, socketsAcrossReload: sockets.length, lifecycle, invalidationTaskSeconds, errors }, null, 2));
  console.log(`${diagnostic ? 'DIAGNOSTIC ONLY (no idle acceptance)' : 'PASS production courseChat + SessionTimelineModel + typed SessionModel + Activity/records mux, pagination/progress/terminal identity/60s idle'}. Evidence: ${directory}`);
} finally { await browser?.close(); await web?.close(); await app.close(); store?.close(); }
