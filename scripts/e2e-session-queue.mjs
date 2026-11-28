import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-queue-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const { CloudConfiguration } = await import('../apps/api/src/cloud/config.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite') });
let browser, context, web, store;
const evidence = { assertions: [], requests: [], errors: [] };
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import { flushCloud, startCloud } from '/src/cloud/sync.ts';
import { cloud } from '/src/cloud/state.ts';
import { useCourseChat, flushChatQueue } from '/src/store/courseChat.ts';
import { browserChatQueue } from '/src/client/chat-queue.ts';
import { retryPendingTaskCommand, submitCloudTask } from '/src/cloud/tasks.ts';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import CloudActivity from '/src/cloud/Activity.tsx';
import { serverRuntime, disposeServerRuntime } from '/src/client/bootstrap.ts';
import { db } from '/src/store/db.ts';
import { markCloudApply } from '/src/cloud/cache.ts';
import { saveConversationModel } from '/src/store/taskModel.ts';
import { readConversationSession } from '/src/store/conversationProducts.ts';
import { newTaskOperation } from '/src/client/task-command-lifetime.ts';
import { accountLifecycle } from '/src/client/account-lifecycle.ts';
import { readPageOriginals } from '/src/client/page-originals.ts';
import { encodeRecoveryValue } from '/src/cloud/recovery-export.ts';
import { useChatAttachments } from '/src/store/chatAttachments.ts';
import { logoutCloud } from '/src/cloud/logout.ts';
import { useSettings } from '/src/store/settings.ts';
import { flushPreferences, readCurrentPreferenceOriginals } from '/src/cloud/preferences.ts';
import { API_BASE_URL } from '/src/api/base.ts';
import { checkOriginalBrowserReceipt } from '/src/cloud/browser-storage.ts';
import { FeedbackHost } from '/src/ui/feedback.tsx';
import i18n from '/src/i18n';
await startCloud(window.owner, { epoch: window.epoch });
await i18n.changeLanguage('zh-CN');
await useCourseChat.getState().bootstrap();
if (!useCourseChat.getState().queued.length) await useCourseChat.getState().loadSession(Number(new URL(location.href).searchParams.get('session') || 900001));
window.probe = {
 state: () => useCourseChat.getState(),
 select: async model => { const id = useCourseChat.getState().activeId; await saveConversationModel(id, (await readConversationSession(id)).defaultModel ?? null, model ? { modelRef: { providerId: 'fixture', model } } : null); },
 selection: async () => (await readConversationSession(useCourseChat.getState().activeId)).defaultModel?.modelRef?.model,
 enqueue: async (text, files = []) => { await useCourseChat.getState().enqueue(text, files, [42]); await flushChatQueue(); return useCourseChat.getState().queued.at(-1); },
 edit: async (id, text) => { useCourseChat.getState().updateQueued(id,text); await flushChatQueue(); },
 clear: async () => { useCourseChat.getState().clearQueue(); await flushChatQueue(); },
 remove: async id => { useCourseChat.getState().removeQueued(id); await flushChatQueue(); },
 send: id => useCourseChat.getState().sendQueuedNow(id),
  retry: retryPendingTaskCommand,
  admission: async operationId => (await serverRuntime(cloud.userId)).taskAdmission(operationId),
  restore: id => browserChatQueue().list(id),
  dispatch: item => browserChatQueue().submit(900001,item,{sessionId:900001,text:item.text}),
  archive: async () => (await (await import('/src/cloud/browser-storage.ts')).readBrowserDraftArchive()).value,
  pageArchive: () => encodeRecoveryValue(readPageOriginals(accountLifecycle.current())),
   reviewExit: logoutCloud,
   stagePreferences: values => {
     for (const value of values) useSettings.getState().update(value);
     return readCurrentPreferenceOriginals(accountLifecycle.current()).map(row => row.operationId);
   },
   flushPreferences,
   reconnect: () => { window.dispatchEvent(new Event('online')); return flushCloud(); },
  enqueueFile: async () => {
    useChatAttachments.getState().add([new File(['original text bytes'], 'retained.txt', { type: 'text/plain' })]);
    for (let tick = 0; tick < 300 && !useChatAttachments.getState().items[0]?.value; tick++) await new Promise(resolve => setTimeout(resolve, 20));
    const file = useChatAttachments.getState().items[0]?.value;
    if (!file) throw new Error('fixture attachment not prepared');
    const item = await probe.enqueue('  exact course original  ', [file]);
    useChatAttachments.getState().consume([file.id]);
    return item;
  },
 mountActivity: () => { if (!window.activityRoot) { window.activityRoot = createRoot(document.getElementById('activity')); window.activityRoot.render(createElement(CloudActivity)); } },
 unmountActivity: () => { window.activityRoot?.unmount(); window.activityRoot = undefined; },
  nonchat: operationId => submitCloudTask('modelOnce','fixture:model',{text:'nonchat original'},operationId),
  newDirect: () => newTaskOperation('direct'),
 retireRuntime: async () => { disposeServerRuntime(); await serverRuntime(window.owner); },
 direct: text => useCourseChat.getState().send(text),
 newDraft: () => useCourseChat.getState().createSession(),
 rows: () => db.chats.toArray(),
 continue: () => { const message = useCourseChat.getState().messages.find(item => item.rowId === 910001); if (!message) throw new Error('continuation fixture missing'); return useCourseChat.getState().retryMessage(message.key); },
  legacyRows: () => db.table('_cloudMeta').where('id').startsWithAnyOf(['session-queue:', 'task-command:', 'task-generation:']).toArray(),
  seedLegacy: (operationId, fileId, instance = API_BASE_URL || location.origin) => db.table('_cloudMeta').put({id:'session-queue:'+JSON.stringify([instance,cloud.userId,'server','interactive'])+':'+operationId,record:{state:'uncertain',item:{id:operationId,text:'legacy original',attachments:[{id:fileId}]}}}),
  checkOriginal: checkOriginalBrowserReceipt,
 file: id => db.files.get(id),
  putFile: id => db.transaction('rw',db.files,()=>{markCloudApply();return db.files.put({ id, blob: new Blob(['fixture']) });}),
 list: () => browserChatQueue().list(900001),
 switchAccount: () => { cloud.userId = 'another-account'; window.dispatchEvent(new Event('wangke:bot-session-ended')); },
};
const activity = document.createElement('main'); activity.id = 'activity'; document.body.append(activity);
const feedback = document.createElement('div'); document.body.append(feedback); createRoot(feedback).render(createElement(FeedbackHost));
document.body.dataset.ready = 'yes';`;
  const localFixture = `
import { useCourseChat, flushChatQueue } from '/src/store/courseChat.ts';
import { db } from '/src/store/db.ts';
window.modelCalls = 0;
const nativeFetch = window.fetch.bind(window);
window.fetch = async (url, init) => {
 if (!String(url).includes('/chat/completions')) return nativeFetch(url,init);
 window.modelCalls++;
 throw new Error('browser_model_execution_forbidden');
};
await useCourseChat.getState().bootstrap();
window.probe = { state: () => useCourseChat.getState(), newDraft: () => useCourseChat.getState().createSession(), enqueue: async (text, files = []) => { await useCourseChat.getState().enqueue(text, files); await flushChatQueue(); return useCourseChat.getState().queued.at(-1); }, send: id => useCourseChat.getState().sendQueuedNow(id), rows: () => db.chats.toArray(),
  putFile: id => db.files.put({ id, blob: new Blob(['fixture']) }), file: id => db.files.get(id),
  edit: async (id, text) => { useCourseChat.getState().updateQueued(id, text); await flushChatQueue(); },
  clear: async () => { useCourseChat.getState().clearQueue(); await flushChatQueue(); },
};
document.body.dataset.ready = 'yes';`;
  const isolationFixture = `
import { cloud } from '/src/cloud/state.ts';
import { useCloudDatabase } from '/src/store/db.ts';
import { browserChatQueue } from '/src/client/chat-queue.ts';
cloud.enabled = true; cloud.userId = window.owner; useCloudDatabase(window.owner);
window.isolatedQueue = await browserChatQueue().list(900001);
document.body.dataset.ready = 'yes';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'session-queue-production-fixture', resolveId: id => ({'/__queue-entry.js':'\0queue-fixture','/__local-entry.js':'\0local-fixture','/__isolation-entry.js':'\0isolation-fixture'})[id],
      load: id => ({'\0queue-fixture':fixture,'\0local-fixture':localFixture,'\0isolation-fixture':isolationFixture})[id],
      configureServer(server) { server.middlewares.use((req,res,next) => { const entry = ({'/__queue':'queue','/__local-queue':'local','/__queue-isolation':'isolation'})[req.url.split('?')[0]]; if (!entry) return next(); res.setHeader('content-type','text/html'); res.end('<script type="module" src="/__'+entry+'-entry.js"></script>'); }); } }],
    server: { host: '127.0.0.1', port: Number(process.env.SESSION_QUEUE_PORT || 52941), strictPort: true, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen();
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
   if (process.env.BROWSER === 'webkit') context = await webkit.launchPersistentContext(path.join(directory, 'webkit-profile'), { headless: true });
   else { browser = await chromium.launch({ headless: true }); context = await browser.newContext(); }
  await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE,'utf8').trim() }, data: { adminPassword: 'queue-password-123' } });
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password: 'queue-password-123' } });
  const { user: { id: owner }, epoch } = await login.json();
  store = new DatabaseStore(path.join(directory,'db.sqlite'),path.join(directory,'files/system-files'));
  const configuration = new CloudConfiguration(store, directory);
  configuration.save(owner, { ...configuration.get(owner), providers: [{ id: 'fixture', name: 'Queue fixture (worker disabled)', protocol: 'openai-chat', apiKey: 'fixture-only', baseUrl: 'https://never-called.invalid/v1', catalogId: '', serves: ['chat'] }], llmModel: { providerId: 'fixture', model: 'fixture' } });
  new CloudRecords(store).apply(owner, [{ id: 'queue-session', table: 'chatSessions', key: 900001, before: null, after: { id: 900001, videoId: '__library_assistant__', title: 'Queue fixture', createdAt: 1 } }]);
  await context.addInitScript(({ owner, epoch }) => { window.owner = owner; window.epoch = epoch; if (location.pathname === '/__queue-isolation') window.__WANGKE_CONFIG__ = {apiBaseUrl:'https://different-server.invalid'}; }, { owner, epoch });
  const observe = page => {
    page.on('pageerror', error => evidence.errors.push(error.message));
    page.on('request', request => { if (request.url().includes('/api/clientRuntime/submitTask')) evidence.requests.push(request.postDataJSON()); });
    page.on('dialog', dialog => void dialog.accept());
  };
  const ready = async page => { await page.goto(`${origin}/__queue`); await page.locator('body[data-ready="yes"]').waitFor({timeout:60000}); };
  const page = await context.newPage(); observe(page); await ready(page);
  const count = operationId => store.db.prepare('SELECT COUNT(*) AS n FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner,operationId).n;
  await page.evaluate(() => probe.select('queued-model'));
  const pending = await page.evaluate(() => probe.enqueue('during this page'));
  assert.equal(await page.evaluate(() => probe.selection()), 'queued-model');
  const trailing = await page.evaluate(() => probe.enqueue('second live FIFO'));
  await page.evaluate(id => probe.edit(id,'edited in the same page'), pending.id);
  assert.equal(await page.evaluate(() => probe.state().queued[0].text),'edited in the same page');
  assert.equal(await page.evaluate(() => probe.state().queued[0].operationId),pending.operationId);
  assert.deepEqual(await page.evaluate(() => probe.state().queued.map(item => item.operationId)),[pending.operationId,trailing.operationId],'active queue preserves FIFO');
  await page.evaluate(id => probe.remove(id),trailing.id);
  assert.equal(count(pending.operationId),0);
  await page.evaluate(() => probe.select('later-composer-model'));
  await page.evaluate(id => probe.send(id),pending.id);
  assert.equal(count(pending.operationId),1, JSON.stringify(await page.evaluate(() => ({ error: probe.state().historyError, queued: probe.state().queued, messages: probe.state().messages }))));
  const pendingInput = JSON.parse(store.db.prepare('SELECT input FROM cloud_tasks WHERE nonce=?').get(pending.operationId).input);
  assert.equal(pendingInput.text,'edited in the same page');
  assert.equal(pendingInput.modelSelection.modelRef.model, 'queued-model');
  assert.equal(await page.evaluate(() => probe.selection()), 'later-composer-model');
  evidence.assertions.push('same-page enqueue/edit/send preserves operation, skills and model');

  const reviewSession = 900003;
  new CloudRecords(store).apply(owner, [{ id: 'review-session', table: 'chatSessions', key: reviewSession, before: null,
    after: { id: reviewSession, videoId: '__library_assistant__', title: 'Exit review fixture', createdAt: 3 } }]);
  const reviewPage = await context.newPage(); observe(reviewPage);
  await reviewPage.goto(`${origin}/__queue?session=${reviewSession}`);
  await reviewPage.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  const firstDuringReview = await reviewPage.evaluate(() => probe.enqueue('server already accepted this'));
  await reviewPage.evaluate(id => probe.send(id), firstDuringReview.id);
  assert.equal(count(firstDuringReview.operationId), 1);
  await reviewPage.waitForFunction(() => probe.state().loading);
  const heldDuringReview = await reviewPage.evaluate(() => probe.enqueue('  keep this next message  '));
  const reviewCompletion = reviewPage.evaluate(() => probe.reviewExit());
  const completionDialog = reviewPage.getByTestId('confirm-dialog-danger');
  await completionDialog.getByText('尚未发送的课程消息: 1', { exact: true }).waitFor();
  const submitsAtReview = evidence.requests.length;
  const taskStatus = store.db.prepare('SELECT status FROM cloud_tasks WHERE owner_id=? AND nonce=?');
  assert.notEqual(taskStatus.get(owner, firstDuringReview.operationId).status, 'cancelled');
  const [unselected, selected] = await reviewPage.evaluate(async () => {
    const ids = probe.stagePreferences([{ userName: 'leave this preference unsent' }, { captionScale: 1.25 }]);
    await probe.flushPreferences();
    return ids;
  });
  assert.ok(unselected && selected && unselected !== selected);
  const preferenceReceipt = store.db.prepare('SELECT status FROM client_commands WHERE owner_id=? AND operation_id=?');
  const preferenceSaves = completionDialog.getByTestId('logout-save-preferences');
  const unselectedSave = preferenceSaves.filter({ hasText: 'userName' });
  const selectedSave = preferenceSaves.filter({ hasText: 'captionScale' });
  assert.equal(preferenceReceipt.get(owner, unselected), undefined);
  assert.equal(preferenceReceipt.get(owner, selected), undefined);
  await selectedSave.click();
  await selectedSave.waitFor({ state: 'hidden' });
  assert.equal(preferenceReceipt.get(owner, selected).status, 'completed');
  assert.equal(preferenceReceipt.get(owner, unselected), undefined);
  assert.equal(await unselectedSave.isVisible(), true);
  // The worker is disabled in this fixture. Deliver its terminal transition via
  // real SQLite so the retained session observes completion over its normal subscription.
  store.db.prepare("UPDATE cloud_tasks SET status='completed', result='{}', updated_at=? WHERE owner_id=? AND nonce=?")
    .run(new Date().toISOString(), owner, firstDuringReview.operationId);
  await reviewPage.waitForFunction(() => !probe.state().loading);
  assert.equal(evidence.requests.length, submitsAtReview);
  assert.equal(count(heldDuringReview.operationId), 0);
  assert.equal((await reviewPage.evaluate(() => probe.pageArchive())).find(row => row.kind === 'courseChatQueued').input.originalText, '  keep this next message  ');
  await completionDialog.getByTestId('confirm-dialog-cancel').click();
  await reviewCompletion;
  assert.deepEqual(await reviewPage.evaluate(() => probe.state().queued.map(item => item.operationId)), [heldDuringReview.operationId]);
  await reviewPage.evaluate(id => probe.send(id), heldDuringReview.id);
  assert.equal(count(heldDuringReview.operationId), 1);
  assert.equal(taskStatus.get(owner, firstDuringReview.operationId).status, 'completed');
  await reviewPage.close();
  evidence.assertions.push('an accepted task can finish during exit review without dispatching the next FIFO item; staying keeps it available for explicit send; only the selected preference operation writes');

  const preferenceRequests = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/clientRuntime/setPreferences')) preferenceRequests.push(request.postDataJSON().payload.args.request);
  });
  let releasePreferenceReceipt, observePreferenceReceipt;
  const receiptGate = new Promise(resolve => { releasePreferenceReceipt = resolve; });
  const sawReceipt = new Promise(resolve => { observePreferenceReceipt = resolve; });
  const receiptRoute = '**/api/clientRuntime/receipt';
  await page.route(receiptRoute, async route => { observePreferenceReceipt(); await receiptGate; await route.continue(); });
  const [beforeReview] = await page.evaluate(() => probe.stagePreferences([{ userName: 'pending receipt crosses exit review' }]));
  await sawReceipt;
  await page.evaluate(() => { window.oldPreferenceDrain = probe.flushPreferences(); });
  const stay = page.evaluate(() => probe.reviewExit());
  const stayDialog = page.getByTestId('confirm-dialog-danger');
  await stayDialog.getByTestId('logout-save-preferences').waitFor();
  await stayDialog.getByTestId('confirm-dialog-cancel').click();
  await stay;
  releasePreferenceReceipt();
  await page.evaluate(() => window.oldPreferenceDrain);
  await page.unroute(receiptRoute);
  assert.equal(preferenceReceipt.get(owner, beforeReview), undefined);
  assert.deepEqual(preferenceRequests, [], 'leaving review does not restore either pre-review permit');
  await page.evaluate(() => probe.reconnect());
  assert.deepEqual(preferenceRequests, [], 'reconnect does not dispatch an unsent preference');
  await page.evaluate(() => probe.flushPreferences());
  assert.deepEqual(preferenceRequests.map(request => request.operationId), [beforeReview]);
  assert.equal(preferenceReceipt.get(owner, beforeReview).status, 'completed');
  evidence.assertions.push('a preference drain paused in receipt lookup cannot write after a complete exit review; a fresh explicit flush can');

  // A response lost AFTER durable admission is recovered read-only.
  const accepted = await page.evaluate(async () => {
    await probe.select(null);
    const item = await probe.enqueue('accepted but response lost');
    await probe.select('not-for-this-queued-message');
    return item;
  });
  await page.route('**/api/clientRuntime/submitTask',async route => { await route.fetch(); await route.abort('failed'); });
  await page.evaluate(id => probe.send(id).catch(() => {}),accepted.id);
  assert.equal(count(accepted.operationId),1);
  assert.equal(JSON.parse(store.db.prepare('SELECT input FROM cloud_tasks WHERE nonce=?').get(accepted.operationId).input).modelSelection.modelRef.model, 'fixture');
  await page.unroute('**/api/clientRuntime/submitTask');
  const beforeReload = evidence.requests.length;
  await page.reload(); await page.locator('body[data-ready="yes"]').waitFor({timeout:60000});
  assert.equal(count(accepted.operationId),1);
  assert.equal(evidence.requests.length,beforeReload);
  assert.equal(await page.evaluate(id => probe.state().queued.some(item => item.id === id),accepted.id),false);
  assert.equal((await page.evaluate(id => probe.retry(id), accepted.operationId)).id, (await page.evaluate(id => probe.admission(id), accepted.operationId)).task.id);
  evidence.assertions.push('accepted response loss → reload → receipt recovery, zero automatic resubmits');

  const uncertain = await page.evaluate(() => probe.enqueueFile());
  await page.route('**/api/clientRuntime/submitTask',route => route.abort('failed'));
  await page.evaluate(id => probe.send(id).catch(() => {}),uncertain.id);
  await page.unroute('**/api/clientRuntime/submitTask');
  const original = (await page.evaluate(() => probe.pageArchive())).find(row => row.key === uncertain.operationId);
  assert.equal(original.kind, 'courseChatSend');
  assert.equal(original.input.originalText, '  exact course original  ');
  assert.equal(original.input.request.input.text, 'exact course original');
  assert.deepEqual(Buffer.from(original.input.files[0].file.$blob, 'base64'), Buffer.from('original text bytes'));
  const notSent = await page.evaluate(() => probe.enqueue('not sent during exit review'));
  const review = page.evaluate(() => probe.reviewExit());
  const dialog = page.getByTestId('confirm-dialog-danger');
  await dialog.getByText('尚未发送的课程消息: 1', { exact: true }).waitFor();
  await dialog.getByText('未确认发送的课程消息: 1', { exact: true }).waitFor();
  assert.equal(await dialog.getByTestId('confirm-dialog-confirm').innerText(), '不保留页面草稿并退出');
  const downloadEvent = page.waitForEvent('download');
  await dialog.getByTestId('logout-export-page').click();
  const archive = JSON.parse(fs.readFileSync(await (await downloadEvent).path(), 'utf8'));
  assert.deepEqual(archive.page.find(row => row.key === uncertain.operationId), original);
  assert.ok(archive.page.some(row => row.key === notSent.operationId && row.kind === 'courseChatQueued'));
  await dialog.getByTestId('confirm-dialog-cancel').click();
  await review;
  assert.equal(count(notSent.operationId), 0);
  assert.deepEqual(await page.evaluate(() => probe.legacyRows()), [], 'new queue, frozen request and admission proof never hit IndexedDB');
  const beforeMissingReload = evidence.requests.length;
  await page.reload(); await page.locator('body[data-ready="yes"]').waitFor({timeout:60000});
  assert.equal(evidence.requests.length,beforeMissingReload);
  assert.equal(count(uncertain.operationId),0);
  assert.deepEqual(await page.evaluate(() => probe.state().queued), []);
  await assert.rejects(page.evaluate(id => probe.retry(id),uncertain.operationId), /task_original_requires_recovery/);
  await assert.rejects(page.evaluate(item => probe.dispatch(item),uncertain), /task_original_requires_recovery/);
  assert.equal(count(uncertain.operationId),0);
  assert.equal(evidence.requests.length,beforeMissingReload);
  assert.deepEqual(await page.evaluate(() => probe.pageArchive()), [], 'unconfirmed page inputs do not survive refresh');
  evidence.assertions.push('same-page export preserves raw text and original bytes; refresh starts empty and cannot resubmit an unknown operation');

  const race = await page.evaluate(() => probe.enqueue('two tabs one command'));
  const second = await context.newPage(); observe(second); await ready(second);
  assert.deepEqual(await second.evaluate(() => probe.state().queued), []);
  await assert.rejects(second.evaluate(item => probe.dispatch(item),race), /task_original_requires_recovery/);
  const beforeRace = evidence.requests.length;
  await Promise.all([page.evaluate(id => probe.send(id).catch(() => {}),race.id),second.evaluate(id => probe.send(id).catch(() => {}),race.id)]);
  assert.equal(count(race.operationId),1);
  assert.equal(evidence.requests.length-beforeRace,1,'one dispatch across two real tabs, not merely Host deduplication');
  evidence.assertions.push('other tabs cannot claim a page-owned command; exactly one submit HTTP');

  const reloadReady = async tab => { await tab.reload(); await tab.locator('body[data-ready="yes"]').waitFor({timeout:60000}); };
  // Recovery stays a private port, not a global side card. Exercise its race
  // with the production queue; the full inline UI is e2e-chat-inline-errors.mjs.
  const lostActivity = await page.evaluate(() => probe.enqueue('Activity accepted response loss'));
  await reloadReady(second);
  await page.route('**/api/clientRuntime/submitTask',async route => { await route.fetch(); await route.abort('failed'); });
  await page.evaluate(id => probe.send(id).catch(() => {}),lostActivity.id);
  await page.unroute('**/api/clientRuntime/submitTask');
  await page.evaluate(() => probe.mountActivity());
  assert.equal(await page.locator('#activity section[data-operation-id]').count(),0);
  const lostRequests = evidence.requests.length;
  await Promise.all([page.evaluate(id => probe.retry(id).catch(() => {}),lostActivity.operationId), second.evaluate(id => probe.send(id).catch(() => {}),lostActivity.id)]);
  assert.equal(count(lostActivity.operationId),1);
  assert.equal(evidence.requests.length,lostRequests,'accepted loss: Activity and queue both query, neither submits');
  assert.notEqual(store.db.prepare('SELECT status FROM cloud_tasks WHERE nonce=?').get(lostActivity.operationId).status,'cancelled','accepted steer receipt recovery must not cancel original task');
  await Promise.all([reloadReady(page),reloadReady(second)]);
  assert.equal(evidence.requests.length,lostRequests);
  evidence.assertions.push('private retry + other-tab chat queue: accepted response loss, zero retry HTTP, one task, no side recovery card');

  for (const winner of ['activity','queue']) {
    const item = await page.evaluate(text => probe.enqueue(text),`Activity missing race ${winner}`);
    await page.route('**/api/clientRuntime/submitTask',route => route.abort('failed'));
    await page.evaluate(id => probe.send(id).catch(() => {}),item.id);
    await page.unroute('**/api/clientRuntime/submitTask');
    const beforeRecovery = evidence.requests.length;
    assert.equal(evidence.requests.length,beforeRecovery);
    assert.equal(count(item.operationId),0);
    await page.evaluate(() => probe.mountActivity());
    assert.equal(await page.locator('#activity section[data-operation-id]').count(),0);
    let reached, release;
    const intercepted = new Promise(resolve => { reached = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const winningTab = page;
    await winningTab.route('**/api/clientRuntime/submitTask',async route => {
      const response = await route.fetch(); reached(); await held; await route.fulfill({response});
    });
    const winningAction = winner === 'activity' ? page.evaluate(id => probe.retry(id),item.operationId)
      : page.evaluate(id => probe.send(id).catch(() => {}),item.id);
    await intercepted;
    if (winner === 'activity') await page.evaluate(id => probe.send(id).catch(() => {}),item.id);
    else assert.match(await page.evaluate(id => probe.retry(id).then(() => '',error => error.message),item.operationId),/task_admission_uncertain/);
    release(); await winningAction;
    await winningTab.unroute('**/api/clientRuntime/submitTask');
    await page.waitForFunction(async id => !(await probe.pageArchive()).some(row => row.key === id),item.operationId);
    assert.equal(evidence.requests.length-beforeRecovery,1,'cross-entry race has one HTTP, not merely Host deduplication');
    assert.equal(count(item.operationId),1);
    await Promise.all([reloadReady(page),reloadReady(second)]);
    assert.equal(evidence.requests.length-beforeRecovery,1);
    assert.equal(count(item.operationId),1);
    assert.equal(await page.evaluate(id => probe.state().queued.some(item => item.id === id),item.id),false);
    evidence.assertions.push(`current-page private retry/queue race (${winner} wins): one HTTP/one task including reload`);
  }

  const nonchatId = await page.evaluate(() => probe.newDirect());
  await page.route('**/api/clientRuntime/submitTask',route => route.abort('failed'));
  await page.evaluate(id => probe.nonchat(id).catch(() => {}),nonchatId);
  await page.unroute('**/api/clientRuntime/submitTask');
  const nonchatBefore = evidence.requests.length;
  let releaseAdmission, sawAdmission;
  const admissionGate = new Promise(resolve => { releaseAdmission = resolve; });
  const admissionReached = new Promise(resolve => { sawAdmission = resolve; });
  const admissionRoute = '**/api/clientRuntime/taskAdmission';
  await page.route(admissionRoute, async route => { sawAdmission(); await admissionGate; await route.continue(); });
  const delayedRetry = page.evaluate(id => probe.retry(id).then(() => '', error => error.message), nonchatId);
  await admissionReached;
  const stayWithTask = page.evaluate(() => probe.reviewExit());
  await page.getByTestId('confirm-dialog-danger').getByTestId('confirm-dialog-cancel').click();
  await stayWithTask;
  releaseAdmission();
  assert.equal(await delayedRetry, 'client_exit_review_open');
  await page.unroute(admissionRoute);
  assert.equal(evidence.requests.length, nonchatBefore);
  assert.equal(count(nonchatId), 0);
  await page.evaluate(() => probe.mountActivity());
  await page.evaluate(id => probe.retry(id),nonchatId);
  assert.equal(await page.locator('#activity section[data-operation-id]').count(),0);
  assert.equal(evidence.requests.length-nonchatBefore,1);
  assert.equal(count(nonchatId),1);
  assert.equal(evidence.requests.at(-1).payload.args.request.kind,'modelOnce');
  evidence.assertions.push('non-chat private retry still uses original kind/input/operation without a side recovery card');
  await page.evaluate(() => probe.unmountActivity());

  for (const invalidate of ['runtime','account']) {
    const item = await page.evaluate(text => probe.enqueue(text),`Activity retired ${invalidate}`);
    await page.route('**/api/clientRuntime/submitTask',route => route.abort('failed'));
    await page.evaluate(id => probe.send(id).catch(() => {}),item.id);
    await page.unroute('**/api/clientRuntime/submitTask');
    await page.evaluate(() => probe.mountActivity());
    assert.equal(await page.locator('#activity section[data-operation-id]').count(),0);
    let reached, release;
    const intercepted = new Promise(resolve => { reached = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/clientRuntime/taskAdmission',async route => {
      const response = await route.fetch(); reached(); await held;
      await route.fulfill({response}).catch(() => {}); // old runtime may abort its fetch
    });
    const before = evidence.requests.length;
    const pendingRetry = page.evaluate(id => probe.retry(id).then(() => '',error => error.message),item.operationId);
    await intercepted;
    if (invalidate === 'runtime') await page.evaluate(() => probe.retireRuntime());
    else await page.evaluate(() => probe.switchAccount());
    release();
    assert.match(await pendingRetry,/client_account_changed|abort/i);
    await page.unroute('**/api/clientRuntime/taskAdmission');
    assert.equal(evidence.requests.length,before,'retired Activity retry cannot submit through generic fallback');
    assert.equal(count(item.operationId),0);
    await reloadReady(page);
    assert.equal(evidence.requests.length,before);
    assert.deepEqual(await page.evaluate(() => probe.state().queued), []);
    assert.deepEqual(await page.evaluate(() => probe.pageArchive()), []);
    evidence.assertions.push(`private retry with delayed missing receipt rejects retired ${invalidate} with zero submit HTTP`);
  }

  new CloudRecords(store).apply(owner, [
    {id:'continue-session',table:'chatSessions',key:900002,before:null,after:{id:900002,videoId:'__library_assistant__',title:'Continuation fixture',createdAt:2}},
    {id:'continue-answer',table:'chats',key:910001,before:null,after:{id:910001,sessionId:900002,videoId:'__library_assistant__',role:'assistant',content:'partial server answer',interrupted:true,interruptReason:'stopped',createdAt:2}},
  ]);
  await page.goto(`${origin}/__queue?session=900002`); await page.locator('body[data-ready="yes"]').waitFor({timeout:60000});
  await page.route('**/api/clientRuntime/submitTask',route => route.abort('failed'));
  await page.evaluate(() => probe.continue());
  await page.unroute('**/api/clientRuntime/submitTask');
  const continuation = evidence.requests.at(-1).payload.args.request;
  assert.equal(continuation.input.action,'continue');
  assert.equal(continuation.input.rowId,910001);
  const beforeContinueReload = evidence.requests.length;
  await reloadReady(page);
  assert.equal(evidence.requests.length,beforeContinueReload);
  await page.evaluate(() => probe.mountActivity());
  assert.equal(await page.locator('#activity section[data-operation-id]').count(),0);
  await assert.rejects(page.evaluate(id => probe.retry(id),continuation.operationId), /task_original_requires_recovery/);
  assert.equal(evidence.requests.length-beforeContinueReload,0);
  assert.equal(count(continuation.operationId),0);
  await reloadReady(page);
  assert.equal(evidence.requests.length-beforeContinueReload,0);
   evidence.assertions.push('production continuation with a missing receipt cannot be retried by its old ID after reload');
  await ready(page);

  // A removed queue reference must not delete original bytes from older clients.
  const localRefs = await context.newPage(); observe(localRefs);
  await ready(localRefs);
  await localRefs.evaluate(() => probe.putFile('shared-queue-file'));
  await localRefs.evaluate(() => probe.seedLegacy('historical-file-operation', 'shared-queue-file'));
  await localRefs.evaluate(id => probe.seedLegacy(id, 'shared-queue-file'), accepted.operationId);
  await localRefs.evaluate(() => probe.seedLegacy('other-instance-operation', 'shared-queue-file', 'https://different-server.invalid'));
  const legacyRows = await localRefs.evaluate(() => probe.legacyRows());
  const legacyReceiptCalls = [];
  localRefs.on('request', request => { if (new URL(request.url()).pathname.includes('/original-receipts/')) legacyReceiptCalls.push(request.method()); });
  const beforeHistoricalLookup = evidence.requests.length;
  assert.equal(await localRefs.evaluate(() => probe.checkOriginal('other-instance-operation')), 'notRecorded');
  assert.equal(await localRefs.evaluate(() => probe.checkOriginal('historical-file-operation')), 'missing');
  assert.equal(await localRefs.evaluate(id => probe.checkOriginal(id), accepted.operationId), 'confirmed');
  assert.deepEqual(legacyReceiptCalls, ['GET', 'GET']);
  assert.equal(evidence.requests.length, beforeHistoricalLookup);
  assert.deepEqual(await localRefs.evaluate(() => probe.legacyRows()), legacyRows);
  const file = { id:'shared-queue-file', name:'fixture.txt', mimeType:'text/plain', size:7 };
  const firstRef = await localRefs.evaluate(file => probe.enqueue('first reference',[file]),file);
  await localRefs.evaluate(file => probe.enqueue('second reference',[file]),file);
  await localRefs.evaluate(id => probe.edit(id,''),firstRef.id);
  assert.ok(await localRefs.evaluate(() => probe.file('shared-queue-file')));
  await localRefs.evaluate(() => probe.clear());
  assert.equal(await localRefs.evaluate(async () => (await probe.file('shared-queue-file')).blob.text()),'fixture');
  assert.match(JSON.stringify(await localRefs.evaluate(() => probe.archive())), /Zml4dHVyZQ==/);
  await assert.rejects(localRefs.evaluate(() => probe.retry('historical-file-operation')), /task_original_requires_recovery/);
  assert.deepEqual(await localRefs.evaluate(() => probe.legacyRows()), legacyRows);
  await localRefs.close();
  evidence.assertions.push('legacy FIFO accepts only this instance for receipt lookup (GET only, confirmed/missing); shared original bytes and historic rows are unchanged');

  const isolated = await page.evaluate(() => probe.enqueue('old account only'));
  const otherServer = await context.newPage(); observe(otherServer);
  await otherServer.goto(`${origin}/__queue-isolation`); await otherServer.locator('body[data-ready="yes"]').waitFor({timeout:60000});
  assert.deepEqual(await otherServer.evaluate(() => window.isolatedQueue),[]);
  evidence.assertions.push('same origin IndexedDB and same account, different configured server sees no old queue');
  await otherServer.close();
  const late = await page.evaluate(() => probe.enqueue('accepted late callback after account switch'));
  let reached, release;
  const intercepted = new Promise(resolve => { reached = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/clientRuntime/submitTask',async route => {
    const response = await route.fetch(); reached(); await held; await route.fulfill({ response });
  });
  const lateSend = page.evaluate(id => probe.send(id).catch(() => {}),late.id);
  await intercepted;
  await page.evaluate(() => probe.switchAccount());
  release(); await lateSend;
  await page.unroute('**/api/clientRuntime/submitTask');
  assert.deepEqual(await page.evaluate(() => probe.state().messages),[],'late acceptance cannot write into new account view');
  assert.equal(count(late.operationId),1,'account switch detaches views, not already accepted server work');
  assert.deepEqual(await page.evaluate(() => probe.list()),[]);
  assert.equal(count(isolated.operationId),0);
  evidence.assertions.push('account switch cannot read/dispatch old queue; delayed accepted callback cannot mutate new account, accepted task is not cancelled');

  // A new tab cannot recover the lazy composer as an active queue. The
  // original page can still create a server session and send once.
  const draftPage = await context.newPage(); observe(draftPage); await ready(draftPage);
  await draftPage.evaluate(() => probe.newDraft());
   const draftItem = await draftPage.evaluate(() => probe.enqueue('lazy draft queue'));
  assert.deepEqual(await second.evaluate(() => probe.restore(0)), []);
  assert.equal(await draftPage.evaluate(() => probe.state().activeId),null,'a lazy draft does not invent a session');
  assert.equal(await draftPage.evaluate(() => probe.state().queued[0].operationId),draftItem.operationId);
  await draftPage.evaluate(id => probe.send(id),draftItem.id);
  assert.notEqual(await draftPage.evaluate(() => probe.state().activeId),900001);
  assert.equal(count(draftItem.operationId),1);
  assert.equal(await draftPage.evaluate(async () => (await probe.rows()).filter(row => row.content === 'lazy draft queue').length),0,'only the server worker may append history');
  evidence.assertions.push('active lazy draft is page-scoped; dispatch creates a server session without local chat history');
  assert.deepEqual(evidence.errors,[]);
  fs.writeFileSync(path.join(directory,'evidence.json'),JSON.stringify(evidence,null,2));
  console.log(`PASS production courseChat + page memory + read-only legacy recovery + two tabs. Evidence: ${directory}`);
} finally { await context?.close(); await browser?.close(); await web?.close(); await app.close(); store?.close(); }
