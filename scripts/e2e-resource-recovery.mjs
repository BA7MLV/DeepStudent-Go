import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import { rotateRestoredGeneration } from './lib/release-generation.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-browser-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudConfiguration } = await import('../apps/api/src/cloud/config.ts');
const dbPath = path.join(directory, 'db.sqlite'), files = path.join(directory, 'files');
let app = buildServer({ dbPath });
let browser, web, store, page, context;
let dropUploadResponse = false, droppedUploadStatus;
const errors = [];
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import '/src/i18n';
import {cloud} from '/src/cloud/state.ts';import {db,useCloudDatabase} from '/src/store/db.ts';
import {serverRuntime,disposeServerRuntime} from '/src/client/bootstrap.ts';
import {accountLifetime} from '/src/client/account-lifecycle.ts';
import {pinDataGeneration} from '/src/client/data-generation.ts';
import {learningEdit} from '/src/client/learning.ts';
import {resourceCommand,uploadResource,recordReadingPosition,recordPlayback,readResources,checkResourceHistoryReceipt} from '/src/client/resources.ts';
import {startResourceCommands,retryResourceCommand,useResourceCommands} from '/src/client/resource-commands.ts';
import {beginExitReview} from '/src/client/exit-review.ts';
import {LogoutReview} from '/src/cloud/LogoutReview.tsx';
import {encodeRecoveryValue} from '/src/cloud/recovery-export.ts';
import {serverClient} from '/src/api/serverClient.ts';
import {submitCloudTask,retryPendingTaskCommand} from '/src/cloud/tasks.ts';
import {newTaskOperation} from '/src/client/task-command-lifetime.ts';
import {readPageOriginals} from '/src/client/page-originals.ts';
import {readBrowserDraftArchive} from '/src/cloud/browser-storage.ts';
import Recovery from '/src/cloud/ResourceRecovery.tsx';
cloud.enabled=true;cloud.userId=window.fixtureOwner;useCloudDatabase(cloud.userId);await db.open();
const {value:{epoch}}=await (await serverRuntime(cloud.userId)).read({kind:'recordHead'});
function start(){pinDataGeneration(accountLifetime(cloud.userId),epoch);startResourceCommands();}
start();
let closeReview;
function Probe(){
 const [mode,setMode]=useState('');const [review,setReview]=useState();
 function reviewExit(){const lifetime=accountLifetime(cloud.userId);closeReview=beginExitReview(lifetime);const counts=new Map(); for(const row of readPageOriginals(lifetime))counts.set(row.kind,(counts.get(row.kind)??0)+1);setReview({lifetime,counts});}
 return React.createElement(React.Fragment,null,
  React.createElement('button',{onClick:()=>setMode('current')},'Current resources'),
  React.createElement('button',{onClick:()=>setMode('history')},'Resource history'),
  React.createElement('button',{onClick:reviewExit},'Review exit'),
  React.createElement('button',{onClick:()=>{closeReview?.();setReview(undefined);}},'Stay'),
  review?React.createElement(LogoutReview,{...review,setConfirmBusy:()=>{}}):null,
  mode?React.createElement(Recovery,{key:mode,currentOnly:mode==='current'}):null);
}
createRoot(document.getElementById('root')).render(React.createElement(React.StrictMode,null,React.createElement(Probe)));
function originalFile(name){return new File([new Uint8Array([0,127,128,255,10,13])],name,{type:'application/octet-stream'});}
window.probe={resource:resourceCommand,upload:(id,name='retained-upload.txt')=>uploadResource(id,name,originalFile(name)),reading:recordReadingPosition,playback:recordPlayback,
 hashHeld:false,hashUpload(id){const file=originalFile('hash-review.txt');const read=file.arrayBuffer.bind(file); file.arrayBuffer=async()=>{file.arrayBuffer=read;await new Promise(resolve=>{probe.releaseHash=resolve;probe.hashHeld=true;});return read();}; return uploadResource(id,file.name,file);},
 retry:retryResourceCommand,check:id=>startResourceCommands().check(id),resources:readResources,text:serverClient.projectText,
 active:()=>useResourceCommands.getState().issues.map(row=>startResourceCommands().get(row.id)),
 pending:()=>db.table('_cloudMeta').where('id').startsWith('resource-command:').toArray(),all:()=>db.table('_cloudMeta').toArray(),issues:()=>useResourceCommands.getState(),
  receipt:async id=>(await serverRuntime(cloud.userId)).receipt(id),
  historyReceipt:checkResourceHistoryReceipt,
  taskReceipt:async id=>(await serverRuntime(cloud.userId)).taskAdmission(id),
  learning:async (operationId, edits)=>(await serverRuntime(cloud.userId)).editLearning({operationId,edits:edits.map(learningEdit),epoch}),
  preferences:async (operationId, changes)=>(await serverRuntime(cloud.userId)).setPreferences({operationId,changes,epoch}),
   submit:(sessionId,operationId,text)=>submitCloudTask('chat','session:'+sessionId,{sessionId,text},operationId),retryTask:retryPendingTaskCommand,
   newTask:()=>newTaskOperation('direct'),
   pageOriginals:()=>readPageOriginals(accountLifetime(cloud.userId)),
  exportDrafts:async ()=>(await readBrowserDraftArchive()).value,
 async seed(row,bytes){if(bytes)row.value.blob=new Blob([new Uint8Array(bytes)],{type:'application/octet-stream'});await db.table('_cloudMeta').put(row)},
 historyBytes:async()=>encodeRecoveryValue(await db.table('_cloudMeta').where('id').startsWith('resource-').toArray()),dispose(){disposeServerRuntime()},restart:start,
};document.body.dataset.ready='true';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'cache'),
    plugins: [{ name: 'resource-recovery-fixture', resolveId: id => id === '/__resource.tsx' ? '\0resource.tsx' : undefined, load: id => id === '\0resource.tsx' ? fixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url !== '/__resources') return next(); res.setHeader('Content-Type', 'text/html'); res.end('<div id="root"></div><script type="module" src="/__resource.tsx"></script>'); }); } }],
     server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false,
       configure(proxy) { proxy.on('proxyRes', (upstream, request, response) => {
         if (!dropUploadResponse || request.method !== 'POST' || !/^\/api\/v1\/projects\/[^/]+\/uploads\?/.test(request.url)) return;
         dropUploadResponse = false;
         droppedUploadStatus = upstream.statusCode;
         response.destroy();
       }); },
     } } } });
   await web.listen();
   const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
   if (process.env.BROWSER === 'webkit') context = await webkit.launchPersistentContext(path.join(directory, 'webkit-profile'), { headless: true });
   else { browser = await chromium.launch({ headless: true }); context = await browser.newContext(); }
  assert.equal((await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: 'resource-recovery-browser-123' } })).status(), 201);
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password: 'resource-recovery-browser-123' } });
   const { user: { id: owner }, epoch: originalEpoch } = await login.json();
  await context.addInitScript(owner => { window.fixtureOwner = owner; }, owner);
  store = new DatabaseStore(path.join(directory, 'db.sqlite'), path.join(directory, 'files/system-files'));
  page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  const ready = async () => { await page.goto(`${origin}/__resources`); await page.locator('body[data-ready="true"]').waitFor({ timeout: 30000 }); };
  await ready();
  let sends = 0;
  await page.route('**/api/clientRuntime/resourceCommand', async route => {
    sends++; const response = await route.fetch(); assert.equal(response.status(), 200); await route.abort('connectionreset');
  });
  const project = await page.evaluate(() => probe.resource({ kind: 'createFolder', name: 'One lost response' }));
  await page.unroute('**/api/clientRuntime/resourceCommand');
  assert.equal(sends, 1);
  assert.deepEqual(await page.evaluate(() => probe.active()), [], 'a matching read-only receipt releases the live original');
  const completed = store.db.prepare("SELECT operation_id FROM client_commands WHERE owner_id=? AND json_extract(result,'$.id')=?").get(owner, project.id).operation_id;
  assert.deepEqual(await page.evaluate(() => probe.historyBytes()), [], 'no disk command, cursor, scope, or completed summary');

  // Drop the response after the actual browser upload, not via route.fetch()
  // which can omit Blob bytes when replaying a WebKit request.
  let uploadPosts = 0;
  await page.route('**/api/v1/projects/*/uploads?*', route => { uploadPosts++; return route.continue(); });
  dropUploadResponse = true;
  const uploaded = await page.evaluate(id => probe.upload(id), project.id);
  assert.equal(uploaded.path, 'retained-upload.txt'); assert.equal(droppedUploadStatus, 201);
  assert.equal(uploadPosts, 1);
  assert.deepEqual([...fs.readFileSync(path.join(files, 'projects', project.id, uploaded.path))], [0,127,128,255,10,13]);
  assert.deepEqual(await page.evaluate(() => probe.active()), []);
  await page.unroute('**/api/v1/projects/*/uploads?*');

  await page.evaluate(id => probe.resource({ kind: 'saveProjectText', projectId: id, path: 'progress.md', text: '# Progress', expectedRevision: null }), project.id);
  const course = (await page.evaluate(id => probe.resources(id), project.id)).entries.find(row => row.name === 'progress.md');
  await context.setOffline(true);
  await page.evaluate(async id => { for (let unit = 1; unit <= 40; unit++) await probe.reading(id, unit); }, course.courseId);
  const offline = await page.evaluate(() => probe.active());
  assert.equal(offline.length, 1, 'forty scroll events coalesce to one in-memory unsent update');
  assert.equal(offline[0].value.request.operation.unit, 40);
  let progressSends = 0;
  await page.route('**/api/clientRuntime/resourceCommand', async route => { progressSends++; await route.continue(); });
  await context.setOffline(false);
  await page.waitForTimeout(650);
  assert.equal(progressSends, 0, 'reconnect cannot implicitly send an unsent update');
  await page.evaluate(id => probe.retry(id), offline[0].id);
  await page.unroute('**/api/clientRuntime/resourceCommand');
  assert.equal(progressSends, 1);
  assert.equal(JSON.parse(store.db.prepare("SELECT value FROM cloud_records WHERE owner_id=? AND table_name='videos' AND record_key=?").get(owner, JSON.stringify(course.courseId)).value).lastUnit, 40);

  // A stable external replay identity returns its receipt and rejects a changed
  // payload locally; it must not make another physical folder.
  const stable = await page.evaluate(() => probe.resource({ kind: 'createFolder', name: 'Stable caller identity' }, 'guest-stable-original'));
  assert.deepEqual(await page.evaluate(() => probe.resource({ kind: 'createFolder', name: 'Stable caller identity' }, 'guest-stable-original')), stable);
  assert.equal(await page.evaluate(async () => { try { await probe.resource({ kind: 'createFolder', name: 'Wrong changed payload' }, 'guest-stable-original'); return false; } catch { return true; } }), true);

  const other = await context.newPage(); other.on('pageerror', error => errors.push(error.message));
  await other.goto(`${origin}/__resources`); await other.locator('body[data-ready="true"]').waitFor();
  let crossTabSends = 0;
  await context.route('**/api/clientRuntime/resourceCommand', async route => { crossTabSends++; await route.continue(); });
  const concurrent = await Promise.all([page, other].map(tab => tab.evaluate(() => probe.resource({ kind: 'createFolder', name: 'Cross-tab exactly once' }, 'guest-cross-tab-identity'))));
  await context.unroute('**/api/clientRuntime/resourceCommand');
  assert.ok(crossTabSends === 1 || crossTabSends === 2); assert.deepEqual(concurrent[0], concurrent[1]);
  assert.equal(store.db.prepare("SELECT count(*) AS count FROM client_commands WHERE owner_id=? AND json_extract(result,'$.name')=?").get(owner, 'Cross-tab exactly once').count, 1);

  let responseReady, releaseResponse;
  const acceptedResponse = new Promise(resolve => { responseReady = resolve; });
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  let admissions = 0;
  await page.route('**/api/clientRuntime/resourceCommand', async route => {
    admissions++; const response = await route.fetch(); responseReady(); await responseGate;
    await route.fulfill({ response }).catch(() => {});
  });
  const heldUpload = page.evaluate(id => probe.upload(id, 'review-upload.txt').catch(error => error.message), project.id);
  await acceptedResponse;
  await page.evaluate(id => probe.reading(id, 42), course.courseId);
  await page.getByRole('button', { name: 'Review exit' }).click();
  const review = page.getByTestId('logout-review');
  assert.equal(await review.locator('li').count(), 3, 'separate queued, unconfirmed, and conflict counts');
  const pageDownload = page.waitForEvent('download');
  await review.getByTestId('logout-export-page').click();
  const exitArchive = JSON.parse(fs.readFileSync(await (await pageDownload).path(), 'utf8'));
  const exportedUpload = exitArchive.page.find(row => row.kind === 'resourceUnconfirmed');
  assert.deepEqual([...Buffer.from(exportedUpload.input.blob.$blob, 'base64')], [0,127,128,255,10,13]);
  assert.equal(exportedUpload.input.blob.name, 'review-upload.txt');
  assert.ok(exitArchive.page.some(row => row.kind === 'resourceQueued' && row.input.request.operation.unit === 42));
  await page.getByRole('button', { name: 'Stay', exact: true }).click();
  releaseResponse();
  assert.match(await heldUpload, /unconfirmed|确认/);
  await page.waitForTimeout(600);
  assert.equal(admissions, 1, 'review boundary blocks the queued sample even after Stay');
  assert.equal(fs.existsSync(path.join(files, 'projects', project.id, 'review-upload.txt')), false, 'admission cannot dispatch the Blob across a review');
  assert.deepEqual(await other.evaluate(() => probe.active()), []);
  await assert.rejects(other.evaluate(id => probe.retry(id), exportedUpload.key), /resource_original_requires_recovery/);
  assert.equal((await page.evaluate(id => probe.check(id), exportedUpload.key)).status, 'uncertain');
  const admitted = () => store.db.prepare('SELECT status,result FROM client_commands WHERE owner_id=? AND operation_id=?').get(owner, exportedUpload.key);
  const admission = JSON.parse(admitted().result).command;
  assert.deepEqual(admission.operation, exportedUpload.input.request.operation);
  await page.unroute('**/api/clientRuntime/resourceCommand');
  await page.evaluate(id => probe.retry(id), exportedUpload.key);
  assert.deepEqual([...fs.readFileSync(path.join(files, 'projects', project.id, 'review-upload.txt'))], [0,127,128,255,10,13]);
  assert.equal(admitted().status, 'completed');
  let writesDuringHashReview = 0;
  await page.route('**/api/clientRuntime/resourceCommand', route => { writesDuringHashReview++; return route.continue(); });
  const hashingUpload = page.evaluate(id => probe.hashUpload(id).catch(error => error.message), project.id);
  await page.waitForFunction(() => probe.hashHeld);
  await page.getByRole('button', { name: 'Review exit' }).click();
  const hashDownload = page.waitForEvent('download');
  await review.getByTestId('logout-export-page').click();
  const hashArchive = JSON.parse(fs.readFileSync(await (await hashDownload).path(), 'utf8'));
  const hashingOriginal = hashArchive.page.find(row => row.input.request.operation.path === 'hash-review.txt');
  assert.equal(hashingOriginal.kind, 'resourceQueued');
  assert.deepEqual([...Buffer.from(hashingOriginal.input.blob.$blob, 'base64')], [0,127,128,255,10,13]);
  await page.getByRole('button', { name: 'Stay', exact: true }).click();
  await page.evaluate(() => probe.releaseHash());
  assert.match(await hashingUpload, /Not submitted|尚未提交/);
  assert.equal(writesDuringHashReview, 0);
  const preparedOriginal = (await page.evaluate(() => probe.active())).find(row => row.id === hashingOriginal.key);
  assert.equal(preparedOriginal.value.request.operationId, hashingOriginal.key, 'hash completion never changes the reserved identity');
  assert.match(preparedOriginal.value.request.operation.sha256, /^[a-f0-9]{64}$/);
  await page.unroute('**/api/clientRuntime/resourceCommand');
  await other.close();

  // Known CAS failures retain the original version and do not offer retry.
  const original = await page.evaluate(id => probe.text(id, 'progress.md'), project.id);
  await page.evaluate(({ id, revision }) => probe.resource({ kind: 'saveProjectText', projectId: id, path: 'progress.md', text: '# Other device', expectedRevision: revision }), { id: project.id, revision: original.revision });
  const conflict = await page.evaluate(async ({ id, revision }) => {
    try { await probe.resource({ kind: 'saveProjectText', projectId: id, path: 'progress.md', text: '# My retained draft', expectedRevision: revision }); }
    catch (error) { return error.message; }
  }, { id: project.id, revision: original.revision });
  assert.match(conflict, /已保留/);
  const pendingConflict = (await page.evaluate(() => probe.active())).find(row => row.value.state === 'conflict' && row.value.request.operation.path === 'progress.md');
  assert.equal(pendingConflict.value.request.operation.text, '# My retained draft');
  assert.equal(pendingConflict.value.request.operation.expectedRevision, original.revision);
  assert.equal((await page.evaluate(id => probe.text(id, 'progress.md'), project.id)).text, '# Other device');
  await page.getByRole('button', { name: 'Current resources' }).click();
  await page.locator(`button[data-operation-id="${pendingConflict.id}"]`).click();
  await page.getByRole('button', { name: /Read current server content|读取服务器当前内容/ }).click();
  assert.equal(await page.getByRole('textbox', { name: /Current server content|服务器当前内容/ }).inputValue(), '# Other device');
  assert.equal(await page.getByRole('textbox', { name: /Your original content|你的原始内容/ }).inputValue(), '# My retained draft');
  assert.equal(await page.getByRole('button', { name: /Retry original on this page|在本页重试原操作/ }).count(), 0);

  // A permanently invalid operation is not retried on reconnect or manual sync.
  let rejectedSends = 0;
  await page.route('**/api/clientRuntime/resourceCommand', async route => { rejectedSends++; await route.continue(); });
  await page.evaluate(async id => { try { await probe.resource({ kind: 'createDirectory', projectId: id, path: '../escape' }); } catch {} }, project.id);
  const rejected = (await page.evaluate(() => probe.active())).find(row => row.value.request.operation.kind === 'createDirectory');
  await assert.rejects(page.evaluate(id => probe.retry(id), rejected.id));
  await page.unroute('**/api/clientRuntime/resourceCommand');
  assert.equal(rejectedSends, 1, 'known validation failures never become a retry loop');

  // Neither a known operation ID nor an unknown legacy deletion is a license
  // to reissue the command or remove the retained original on startup.
  const historical = `resource-command:${completed}`;
  const missingHistorical = 'resource-command:resource-legacy-unknown-delete';
  const seed = { id: historical, value: { protocol: 1, state: 'uncertain', request: { operationId: completed, operation: { kind: 'createFolder', name: 'One lost response' } } } };
  await page.evaluate(({ seed, id, revision, missingHistorical }) => Promise.all([
    probe.seed(seed, [0,1,2,253,254,255]),
    probe.seed({ id: missingHistorical, value: { state: 'uncertain', request: { operationId: 'resource-legacy-unknown-delete', operation: { kind: 'remove', projectId: id, path: 'progress.md', revision } } } }),
    probe.seed({ id: 'resource-archived:resource-fixture-archived', value: { stored: { value: seed.value } } }, [4,0,251]),
    probe.seed({ id: `resource-completed:${seed.value.request.operationId}`, value: { operationId: seed.value.request.operationId } }),
  ]), { seed, id: project.id, revision: original.revision, missingHistorical });
  const oldHistory = await page.evaluate(() => probe.historyBytes());
  const workflowSnapshot = () => store.db.prepare('SELECT * FROM resource_workflows ORDER BY operation_id').all();
  // Seed a pending journal marker; a receipt must not run its rollback.
  const pendingId = exportedUpload.key;
  const fixtureWorkflowId = 'resource-legacy-unknown-delete';
  store.db.prepare("INSERT INTO client_commands(owner_id,operation_id,digest,status) VALUES(?,?,?,'pending')").run(owner, fixtureWorkflowId, 'fixture');
  store.db.prepare("INSERT INTO resource_workflows(owner_id,operation_id,binding,updated_at) VALUES(?,?,'',0)").run(owner, fixtureWorkflowId);
  const workflows = workflowSnapshot();
  const scopeCount = () => store.db.prepare('SELECT count(*) AS n FROM resource_command_scopes').get().n;
  const scopes = scopeCount();
  const beforeHistory = [];
  const observe = req => { if (req.url().includes('/api/')) beforeHistory.push([req.method(), new URL(req.url()).pathname]); };
  page.on('request', observe);
  await page.getByRole('button', { name: 'Resource history' }).click();
  await page.locator(`button[data-operation-id="${historical}"]`).click();
  assert.deepEqual(beforeHistory, [], 'opening history is local only');
  await page.getByRole('button', { name: /Check original receipt|核对原回执/ }).click();
  await page.getByRole('status').getByText(/Confirmed|已确认/).waitFor();
  const historicalDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: /Export complete original|导出完整原稿/ }).click();
  const readHistory = JSON.parse(fs.readFileSync(await (await historicalDownload).path(), 'utf8'));
  assert.deepEqual([...Buffer.from(readHistory.value.blob.$blob, 'base64')], [0,1,2,253,254,255]);
  assert.equal((await page.evaluate(id => probe.historyReceipt(id), missingHistorical)).status, 'unconfirmed');
  assert.deepEqual(beforeHistory, [['GET', `/api/v1/cloud/original-receipts/${completed}`], ['GET', `/api/v1/cloud/original-receipts/${fixtureWorkflowId}`]]);
  page.off('request', observe);
  assert.equal((await page.evaluate(id => probe.receipt(id), fixtureWorkflowId)).status, 'uncertain');
  assert.equal((await page.evaluate(id => probe.receipt(id), pendingId)).status, 'completed');
  assert.deepEqual(workflowSnapshot(), workflows);
  assert.equal(scopeCount(), scopes);
  assert.deepEqual(await page.evaluate(() => probe.historyBytes()), oldHistory);
  await assert.rejects(page.evaluate(id => probe.retry(id), completed), /resource_original_requires_recovery/);
  store.db.prepare('DELETE FROM resource_workflows WHERE owner_id=? AND operation_id=?').run(owner, fixtureWorkflowId);
  store.db.prepare('DELETE FROM client_commands WHERE owner_id=? AND operation_id=?').run(owner, fixtureWorkflowId);
  await ready();
  assert.deepEqual(await page.evaluate(() => probe.active()), [], 'refresh cannot activate old originals');
  assert.deepEqual(await page.evaluate(() => probe.historyBytes()), oldHistory);
  assert.equal((await page.evaluate(id => probe.text(id, 'progress.md'), project.id)).text, '# Other device');

  // Restore actual SQLite and file bytes from before a later successful write,
  // without navigating the old tab. Keep the API origin and session unchanged.
  const sessionId = 3921, studyId = crypto.randomUUID(), preferenceId = crypto.randomUUID();
  const [taskId, staleTaskId] = await page.evaluate(() => [probe.newTask(), probe.newTask()]);
  const configuration = new CloudConfiguration(store, directory);
  configuration.save(owner, { ...configuration.get(owner), providers: [{ id: 'fixture', name: 'Fixture', baseUrl: 'https://fixture.invalid/v1', protocol: 'openai-chat', apiKey: 'fixture-only', catalogId: '', serves: ['chat'] }], llmModel: { providerId: 'fixture', model: 'fixture' } });
  const initialTask = await page.evaluate(async ({ sessionId, taskId }) => {
    await probe.learning('restore-fixture-create-session', [{ kind: 'conversationSession', expected: null, value: { id: sessionId, title: 'Before backup', videoId: '', createdAt: 1 } }]);
    return probe.submit(sessionId, taskId, 'Original task accepted before backup');
  }, { sessionId, taskId });
  const backup = path.join(directory, 'backup.sqlite');
  await store.db.backup(backup);
  fs.cpSync(files, path.join(directory, 'backup-files'), { recursive: true });
  await page.evaluate(id => probe.resource({ kind: 'saveProjectText', projectId: id, path: 'post-backup.md', text: 'discarded by restore', expectedRevision: null }), project.id);
  assert.equal(fs.readFileSync(path.join(files, 'projects', project.id, 'post-backup.md'), 'utf8'), 'discarded by restore');
  await page.route('**/api/clientRuntime/resourceCommand', route => route.abort('connectionreset'));
  await page.evaluate(async id => { try { await probe.resource({ kind: 'saveProjectText', projectId: id, path: 'scope-guard.md', text: 'keep local only', expectedRevision: null }); } catch {} }, project.id);
  await page.unroute('**/api/clientRuntime/resourceCommand');
  store.close(); store = undefined;
  await app.close();
  // Move the superseded test files aside, and publish the sealed fixture bytes.
  fs.renameSync(files, path.join(directory, 'displaced-files'));
  for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, dbPath + '.displaced' + suffix);
  fs.copyFileSync(backup, dbPath);
  fs.cpSync(path.join(directory, 'backup-files'), files, { recursive: true });
  store = new DatabaseStore(dbPath, path.join(files, 'system-files'));
  const restoredEpoch = crypto.randomUUID();
  assert.equal(rotateRestoredGeneration(store.db, restoredEpoch), restoredEpoch);
  app = buildServer({ dbPath });
  await app.listen({ host: '127.0.0.1', port: Number(new URL(api).port) });
  assert.equal(fs.existsSync(path.join(files, 'projects', project.id, 'post-backup.md')), false);
  const studyEdit = { kind: 'studyTime', date: '2026-11-13', updatedAt: 1, seconds: 15 };
  const themeChange = { key: 'theme', expected: null, value: 'dark' };
  await assert.rejects(page.evaluate(({ studyId, studyEdit }) => probe.learning(studyId, [studyEdit]), { studyId, studyEdit }), /records_generation_changed/);
  await assert.rejects(page.evaluate(({ preferenceId, themeChange }) => probe.preferences(preferenceId, [themeChange]), { preferenceId, themeChange }), /records_generation_changed/);
  await assert.rejects(page.evaluate(({ sessionId, staleTaskId }) => probe.submit(sessionId, staleTaskId, 'Keep my task draft'), { sessionId, staleTaskId }), /records_generation_changed/);
  assert.ok(await page.evaluate(id => probe.pageOriginals().some(row => row.key === id && row.input.command.input.text === 'Keep my task draft'), staleTaskId));
  assert.equal(await page.evaluate(id => probe.all().then(rows => rows.find(row => row.id === 'task-command:'+id)), staleTaskId), undefined);
  assert.equal((await page.evaluate(id => probe.taskReceipt(id), staleTaskId)).status, 'missing');
  assert.equal((await page.evaluate(id => probe.taskReceipt(id), taskId)).task.id, initialTask.id);
  assert.equal((await page.evaluate(() => probe.receipt('restore-fixture-create-session'))).status, 'completed');
  for (const id of [studyId, preferenceId]) assert.equal((await page.evaluate(id => probe.receipt(id), id)).status, 'missing');
  for (const [url, data] of [['', { nonce: staleTaskId, kind: 'chat', resource: `session:${sessionId}`, input: { sessionId, text: 'Legacy submit' } }], [`/${initialTask.id}/cancel`], [`/${initialTask.id}/commands`, { nonce: staleTaskId, action: 'answerAsk', value: 'Stale answer' }]]) {
    const rejected = await context.request.post(`${origin}/api/v1/cloud/tasks${url}`, { headers: { 'x-wangke-data-epoch': originalEpoch }, data });
    assert.equal(rejected.status(), 409);
    assert.equal((await rejected.json()).error, 'records_generation_changed');
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM cloud_task_commands WHERE task_id=?').get(initialTask.id).n, 0);
  assert.equal(store.db.prepare('SELECT status FROM cloud_tasks WHERE id=?').get(initialTask.id).status, initialTask.status);
  assert.equal((await page.evaluate(id => probe.receipt(id), completed)).status, 'completed');
  let staleWrites = 0;
  await page.route('**/api/clientRuntime/resourceCommand', async route => { staleWrites++; await route.continue(); });
  const staleDraft = (await page.evaluate(() => probe.active())).find(row => row.value.request.operation.path === 'scope-guard.md');
  await assert.rejects(page.evaluate(id => probe.retry(id), staleDraft.id), /generation|代次/);
  await page.unroute('**/api/clientRuntime/resourceCommand');
  assert.equal(staleWrites, 0);
  const scopeDrafts = await page.evaluate(() => probe.active());
  assert.ok(scopeDrafts.some(row => row.value.errorCode === 'records_generation_changed' && row.value.request.operation.text === 'keep local only'), JSON.stringify(scopeDrafts));
  const staleCommand = scopeDrafts.find(row => row.value.request.operation.text === 'keep local only').value.request;
  const missing = await page.evaluate(id => probe.receipt(id), staleCommand.operationId);
  assert.equal(missing.status, 'missing');
  assert.equal(missing.resourceEpoch, restoredEpoch);
  assert.equal(fs.existsSync(path.join(directory, 'files/projects', project.id, 'scope-guard.md')), false);
  const fresh = await context.newPage();
  await fresh.goto(`${origin}/__resources`);
  await fresh.locator('body[data-ready="true"]').waitFor();
  const legacyTask = { id: `task-command:${staleTaskId}`, status: 'uncertain', command: { operationId: staleTaskId, epoch: originalEpoch, kind: 'chat', resource: `session:${sessionId}`, input: { sessionId, text: 'Historical task original' } } };
  await fresh.evaluate(row => probe.seed(row), legacyTask);
  await assert.rejects(fresh.evaluate(id => probe.retryTask(id), staleTaskId), /task_original_requires_recovery/);
  assert.deepEqual(await fresh.evaluate(id => probe.all().then(rows => rows.find(row => row.id === id)), legacyTask.id), legacyTask);
  assert.match(JSON.stringify(await fresh.evaluate(() => probe.exportDrafts())), /Historical task original/);
  await fresh.evaluate(({ studyId, studyEdit }) => probe.learning(studyId, [studyEdit]), { studyId, studyEdit });
  await fresh.evaluate(({ preferenceId, themeChange }) => probe.preferences(preferenceId, [themeChange]), { preferenceId, themeChange });
  const freshTaskId = await fresh.evaluate(() => probe.newTask());
  const freshSessionId = sessionId + 1;
  const freshTask = await fresh.evaluate(async ({ sessionId, taskId }) => {
    await probe.learning('restore-fixture-fresh-session', [{ kind: 'conversationSession', expected: null, value: { id: sessionId, title: 'After restore', videoId: '', createdAt: 1 } }]);
    return probe.submit(sessionId, taskId, 'New task after restore');
  }, { sessionId: freshSessionId, taskId: freshTaskId });
  assert.equal((await fresh.evaluate(id => probe.taskReceipt(id), freshTaskId)).task.id, freshTask.id);
  await fresh.evaluate(id => probe.resource({ kind: 'saveProjectText', projectId: id, path: 'fresh.md', text: 'current generation', expectedRevision: null }), project.id);
  assert.equal(fs.readFileSync(path.join(files, 'projects', project.id, 'fresh.md'), 'utf8'), 'current generation');
  await fresh.close();
  assert.deepEqual(errors, []);
  await page.screenshot({ path: path.join(directory, 'resource-recovery.png'), fullPage: true });
  console.log('PASS browser lost receipts/uploads, page-only retry, exit review and binary export, frozen CAS, read-only history and restore generation fence', directory);
} catch (error) {
  if (page && !page.isClosed()) { await page.screenshot({ path: path.join(directory, 'failure.png'), fullPage: true }); fs.writeFileSync(path.join(directory, 'failure.html'), await page.content()); }
  if (errors.length) console.error('Browser errors:', errors);
  throw error;
} finally { await context?.close(); await browser?.close(); await web?.close(); await app.close(); store?.close(); }
