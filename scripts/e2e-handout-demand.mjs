/** Real API + HandoutPanel source modules, no startCloud/global baseline. This
 * proves the domain adapter only, not production startup/scale/offline behavior. */
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { createServer } from 'vite';
import { buildHandoutDocx } from '../packages/study-core/src/handout/docx.ts';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { unzipSync, strFromU8 } from 'fflate';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'handout-demand-'));
Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret'), CLOUD_WORKER_DISABLED: '1' });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const { parseHandoutPersist, handoutEditBaseline } = await import('../apps/api/src/cloud/handout-edit.ts');
const { CloudTaskRunner } = await import('../apps/api/src/cloud/tasks.ts');
const { CloudConfiguration } = await import('../apps/api/src/cloud/config.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite'), fetch: async () => { throw new Error('external_fetch_forbidden'); } });
const evidence = { browser: process.env.BROWSER ?? 'chromium', checks: [], requests: [], errors: [], wireLeaks: [] };
let web, browser, context, store, runner;
let releaseHeldSave;
const holdAcceptedSave = new Promise(resolve => { releaseHeldSave = resolve; });
try {
  // This private executor build never overwrites the shared production dist.
  fs.symlinkSync(path.resolve('node_modules'), path.join(directory, 'node_modules'), 'dir');
  await build({ entryPoints: ['apps/api/runtime/node.ts', 'apps/api/runtime/image-process.ts'], outdir: path.join(directory, 'runtime'), outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external' });
  const { executeNodeTask } = await import(pathToFileURL(path.join(directory, 'runtime/node.mjs')).href);
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import HandoutPanel from '/src/components/HandoutPanel.tsx';
import {FeedbackHost} from '/src/ui/feedback.tsx';
import {cloud} from '/src/cloud/state.ts';
import {db,useCloudDatabase} from '/src/store/db.ts';
import {markCloudApply} from '/src/cloud/cache.ts';
import {serverRuntime} from '/src/client/bootstrap.ts';
import {accountLifetime,invalidateAccountLifetime} from '/src/client/account-lifecycle.ts';
import {pinDataGeneration} from '/src/client/data-generation.ts';
import {readPageOriginals} from '/src/client/page-originals.ts';
import {readBrowserDraftArchive,clearRebuildableBrowserCaches} from '/src/cloud/browser-storage.ts';
import {logoutCloud} from '/src/cloud/logout.ts';
import {persistHandoutEdit} from '/src/pipelines/handoutEdit.ts';
import i18n from '/src/i18n';
import '/src/theme.css'; import '/src/i18n/index.ts';
cloud.enabled=true; cloud.userId=window.owner; useCloudDatabase(window.owner); await db.open();
pinDataGeneration(accountLifetime(window.owner), window.epoch);
await i18n.changeLanguage('zh-CN');
await db.transaction('rw',db.handouts,async()=>{markCloudApply();await db.handouts.put({id:50121,videoId:'handout-course',createdAt:1,title:'stale IDB document',outlineJson:'{}',sectionsJson:'[]',blob:{$file:'stale-file'}});});
const legacyId='handout-edit-draft:50121:legacy', meta=db.table('_cloudMeta');
if (!await meta.get(legacyId)) await meta.put({id:legacyId,value:{summary:'prior device original',original:{blob:new Blob(['legacy original bytes'])}}});
const runtime=await serverRuntime(window.owner);
const handles=[];const latestHandout=runtime.latestHandout;runtime.latestHandout=id=>{const handle=latestHandout(id);handles.push(handle);return handle;};
let select;
function App(){const [id,setId]=useState('handout-course');select=setId;return React.createElement(React.Fragment,null,React.createElement(FeedbackHost),React.createElement(HandoutPanel,{videoId:id,hasSubtitles:true}));}
const root=createRoot(document.getElementById('root')); root.render(React.createElement(App));
window.probe={select:id=>select(id),latest:async id=>(await runtime.read({kind:'latestHandout',videoId:id})).value,
 count:()=>db.handouts.count(),originals:()=>readPageOriginals(accountLifetime(window.owner)),
 async queueTwoSaves(){
  const original=(await probe.latest('save-course')).record.value;
  const sections=JSON.parse(original.sectionsJson);
  const save=(summary,text)=>persistHandoutEdit(original,sections,summary,{target:'sum',block:{type:'lead',text}}).then(()=> 'completed',error=>error.message);
  window.racingHandoutSaves=[save('ACCEPTED WHILE LEAVING','ACCEPTED WHILE LEAVING'),save('QUEUED WHILE LEAVING','  QUEUED WHILE LEAVING  ')];
 },
 commands:()=>meta.where('id').startsWithAnyOf(['task-command:','handout-edit-draft:']).primaryKeys(),
 archive:async()=>(await readBrowserDraftArchive()).value,clearCache:clearRebuildableBrowserCaches,reviewExit:logoutCloud,
handles:()=>handles.map(handle=>handle.model.diagnostics()),invalidate:invalidateAccountLifetime,stop:()=>root.unmount()};document.body.dataset.ready='yes';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'), plugins: [{
    name: 'handout-demand-fixture', resolveId: id => id === '/__handout-entry.js' ? '\0handout-demand' : undefined,
    load: id => id === '\0handout-demand' ? fixture : undefined,
    configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url !== '/__handout') return next(); res.setHeader('content-type', 'text/html'); res.end('<style>#root{height:900px}</style><div id="root"></div><script type="module" src="/__handout-entry.js"></script>'); }); },
  }], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen(); const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  const contextOptions = { viewport: { width: 1200, height: 1000 }, acceptDownloads: true };
  if (evidence.browser === 'webkit') {
    context = await webkit.launchPersistentContext(path.join(directory, 'webkit-profile'), { headless: true, ...contextOptions });
  } else {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext(contextOptions);
  }
  const password = 'handout-demand-password-123';
  await context.request.post(origin + '/api/v1/bootstrap/initialize', { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: password } });
  const login = await context.request.post(origin + '/api/v1/auth/password/login', { data: { password } });
  const { user: { id: owner }, epoch } = await login.json();
  store = new DatabaseStore(path.join(directory, 'db.sqlite'), path.join(directory, 'files/system-files'));
  const records = new CloudRecords(store);
  runner = new CloudTaskRunner(store, { records, configuration: new CloudConfiguration(store, path.join(directory, 'config')), filesDir: path.join(directory, 'files'),
    fetch: async () => { throw new Error('manual_edit_must_not_call_model'); }, executors: { node: async context => {
      assert.equal(context.task.kind, 'handoutEdit'); assert.equal(context.task.input.action, 'persist');
      if (context.task.input.summary === 'ACCEPTED WHILE LEAVING') await holdAcceptedSave;
      return executeNodeTask(context);
    } } });
  runner.start(api);
  const put = (table, value) => {
    const key = value.id ?? value.videoId;
    records.apply(owner, [{ id: crypto.randomUUID(), table, key, before: records.get(owner, table, key), after: value,
      baseRevision: store.db.prepare('SELECT revision FROM cloud_records WHERE owner_id=? AND table_name=? AND record_key=?').get(owner, table, JSON.stringify(key))?.revision }]);
  };
  const sections = [{ heading: 'Selected server section', blocks: [{ type: 'para', text: 'Complete authoritative content.' }, { type: 'figure', ts: 12.5, caption: 'Only referenced frame' }] }];
  const docx = Buffer.from(await (await buildHandoutDocx({ title: 'Server handout', courseName: 'Server course', date: '2026-11-10', summary: 'Server summary', sections, images: new Map() })).arrayBuffer());
  const upload = async (bytes, name, type) => {
    const response = await context.request.post(origin + '/api/v1/files', { headers: { 'x-wangke-data-epoch': epoch, 'content-type': 'application/octet-stream', 'x-file-name': name, 'x-file-mime': type }, data: bytes });
    assert.equal(response.status(), 201, await response.text()); return (await response.json()).id;
  };
  const docFile = await upload(docx, 'selected.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNQ6ggFAAHPAQDsDsABAAAAAElFTkSuQmCC', 'base64');
  const frameFile = await upload(imageBytes, 'frame.png', 'image/png');
  const unusedFile = await upload(Buffer.from('unreferenced-file-original'), 'unused.txt', 'text/plain');
  put('videos', { id: 'handout-course', name: 'Server course', createdAt: 1, size: 1, duration: 30, status: 'transcribed' });
  put('videos', { id: 'empty-course', name: 'Empty course', createdAt: 2, size: 1, duration: 30, status: 'transcribed' });
  put('videos', { id: 'save-course', name: 'Save course', createdAt: 3, size: 1, duration: 30, status: 'transcribed', fileDeleted: true });
  put('handouts', { id: 67000, videoId: 'save-course', createdAt: 3, title: 'Successful manual edit', blob: { $file: docFile }, outlineJson: JSON.stringify({ summary: 'Editable summary' }),
    sectionsJson: JSON.stringify([{ heading: 'Complete section', blocks: [{ type: 'para', text: 'Complete retained paragraph' }] }]) });
  for (let index = 1; index <= 121; index++) put('handouts', { id: 50000 + index, videoId: 'handout-course', createdAt: index, title: index === 121 ? 'Server handout' : `historic-document-${index}`,
    blob: { $file: docFile }, outlineJson: JSON.stringify({ summary: index === 121 ? 'Server summary' : `UNRELATED_HISTORY_BODY_${index}` }),
    sectionsJson: index === 121 ? JSON.stringify(sections) : '[]' });
  for (let id = 1; id <= 61; id++) put('frames', { id: 80000 + id, videoId: 'handout-course', ts: id === 61 ? 12.5 : id + 100, kind: 'slide', blob: { $file: id === 61 ? frameFile : unusedFile }, caption: id === 61 ? 'reference-caption-not-requested' : 'UNRELATED_FRAME_BODY' });
  await context.addInitScript(({ owner, epoch }) => { window.owner = owner; window.epoch = epoch; }, { owner, epoch });
  const page = await context.newPage();
  page.on('pageerror', error => evidence.errors.push(error.message));
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) evidence.requests.push({ path: new URL(request.url()).pathname, body: request.postData() }); });
  page.on('websocket', socket => socket.on('framereceived', frame => { if (/UNRELATED_HISTORY_BODY|UNRELATED_FRAME_BODY|reference-caption-not-requested/.test(String(frame.payload))) evidence.wireLeaks.push(String(frame.payload).slice(0, 200)); }));
  await page.goto(origin + '/__handout'); await page.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  await expect(page.getByTestId('handout-doc')).toContainText('Server summary');
  await expect(page.getByTestId('handout-doc')).toContainText('Server course');
  assert.equal(await page.evaluate(() => probe.count()), 1, 'selected projection does not promote a partial catalog into IDB');
  const selected = await page.evaluate(() => probe.latest('handout-course'));
  assert.equal(selected.record.key, 50121); assert.deepEqual(selected.media.frames, [{ ts: 12.5, blob: { $file: frameFile } }]);
  assert.ok(JSON.stringify(selected).length < 4096);
  await expect(page.getByTestId('handout-doc').locator('img')).toHaveAttribute('src', `/api/v1/files/${frameFile}`);
  assert.equal(evidence.requests.some(item => item.path.endsWith('/' + unusedFile)), false);
  const downloadWait = page.waitForEvent('download'); await page.getByTestId('handout-export').click();
  const download = await downloadWait; const saved = path.join(directory, download.suggestedFilename()); await download.saveAs(saved);
  assert.deepEqual(fs.readFileSync(saved), docx, 'export keeps the complete original DOCX bytes');
  evidence.checks.push('real panel selects latest of 121 complete versions despite stale IDB; only one referenced frame metadata (no caption/unreferenced body) and course title; actual export bytes equal complete server DOCX');
  await page.evaluate(() => probe.select('empty-course'));
  await expect(page.getByTestId('handout-empty')).toBeVisible();
  await expect(page.getByTestId('handout-doc')).toHaveCount(0);
  put('handouts', { ...records.get(owner, 'handouts', 50121), title: 'Old course changed while detached' });
  assert.equal((await page.evaluate(() => probe.handles())).filter(handle => handle.active).length, 1);
  await page.evaluate(() => probe.select('handout-course'));
  await expect(page.getByTestId('handout-doc')).toContainText('Server summary');
  const indexSql = store.db.prepare("SELECT sql FROM sqlite_schema WHERE name='cloud_records_handout_latest'").get().sql;
  store.db.exec('DROP INDEX cloud_records_handout_latest');
  const original = records.get(owner, 'handouts', 50121);
  put('handouts', { ...original, title: 'Remote updated title' });
  await page.getByTestId('handout-read-error').waitFor();
  await expect(page.getByTestId('handout-doc')).toContainText('Server summary');
  await expect(page.getByTestId('handout-export')).toBeDisabled();
  await expect(page.getByTestId('handout-empty')).toHaveCount(0);
  store.db.exec(indexSql);
  await page.getByTestId('handout-read-error').getByRole('button').click();
  await expect(page.getByTestId('handout-doc')).toContainText('Remote updated title');
  await expect(page.getByTestId('handout-export')).toBeEnabled();
  evidence.checks.push('course switching never displays another course document as empty/current; real SQL read failure retains prior document, disables export, has explicit retry and recovers authoritative title');
  const summaryBlock = page.locator('[data-hd-anchor="sum"]'); await summaryBlock.hover();
  await summaryBlock.locator('.hd-hover-actions .hd-act-edit').click();
  const edit = page.getByTestId('handout-edit-input').locator('textarea');
  const rawSummary = '  USER UNSAVED SUMMARY  ';
  await edit.fill(rawSummary);
  const openDraft = (await page.evaluate(() => probe.originals())).find(row => row.kind === 'handoutDraft');
  assert.equal(openDraft.input.block.text, rawSummary);
  put('handouts', { ...records.get(owner, 'handouts', 50121), outlineJson: JSON.stringify({ summary: 'Concurrent committed summary' }) });
  put('handouts', { ...original, id: 50122, createdAt: 122, title: 'Newly generated document' });
  await expect.poll(() => page.evaluate(async () => (await probe.latest('handout-course')).record.key)).toBe(50122);
  await expect(page.locator('[data-handout-latest-id]')).toHaveAttribute('data-handout-latest-id', '50122');
  await expect(page.locator('[data-handout-id]')).toHaveAttribute('data-handout-id', '50121');
  await expect(edit).toHaveValue(rawSummary);
  await expect(page.getByTestId('handout-doc')).not.toContainText('Newly generated document');
  await page.getByTestId('handout-edit-save').click();
  await expect.poll(() => page.evaluate(() => probe.originals().find(row => row.kind === 'handoutSave')?.input.status), { timeout: 30000 }).toBe('notConfirmed');
  const originals = await page.evaluate(() => probe.originals());
  const unconfirmed = originals.find(row => row.kind === 'handoutSave');
  assert.equal(unconfirmed.input.summary, 'USER UNSAVED SUMMARY');
  assert.equal(unconfirmed.input.raw.block.text, rawSummary);
  assert.equal(unconfirmed.input.expected.outlineJson, original.outlineJson);
  const rejectedCommand = originals.find(row => row.kind === 'taskAdmission' && row.key === unconfirmed.input.operationId).input;
  assert.equal(rejectedCommand.command.input.expected.outlineJson, original.outlineJson);
  assert.throws(() => handoutEditBaseline(records, owner, parseHandoutPersist(rejectedCommand.command.input)), /handout_edit_conflict/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM cloud_tasks WHERE owner_id=? AND nonce=?').get(owner, rejectedCommand.command.operationId).n, 0, 'CAS rejects admission before executing any job');
  assert.equal(JSON.parse(records.get(owner, 'handouts', 50121).outlineJson).summary, 'Concurrent committed summary');
  assert.equal(records.get(owner, 'handouts', 50122).title, 'Newly generated document');
  await expect(page.getByTestId('handout-doc')).toContainText('USER UNSAVED SUMMARY');
  await page.screenshot({ path: path.join(directory, 'handout-draft-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(directory, 'handout-draft-mobile.png') });
  const beforeReview = evidence.requests.filter(row => row.path.endsWith('/submitTask')).length;
  const review = page.evaluate(() => probe.reviewExit());
  const reviewDialog = page.getByTestId('confirm-dialog-danger');
  await expect(reviewDialog).toContainText('未确认的讲义修改: 1');
  const archiveEvent = page.waitForEvent('download');
  await reviewDialog.getByTestId('logout-export-page').click();
  const pageArchive = JSON.parse(fs.readFileSync(await (await archiveEvent).path(), 'utf8'));
  assert.equal(pageArchive.page.find(row => row.kind === 'handoutSave').input.raw.block.text, rawSummary);
  await reviewDialog.getByTestId('confirm-dialog-cancel').click();
  await review;
  assert.equal(evidence.requests.filter(row => row.path.endsWith('/submitTask')).length, beforeReview, 'exit review does not submit or retry');
  const legacyArchive = await page.evaluate(() => probe.archive());
  await page.evaluate(() => probe.clearCache());
  assert.deepEqual(await page.evaluate(() => probe.archive()), legacyArchive);
  assert.deepEqual(Buffer.from(legacyArchive.originals[0].value.original.blob.$blob, 'base64'), Buffer.from('legacy original bytes'));
  const fresh = await context.newPage();
  const freshSubmits = [];
  fresh.on('request', request => { if (new URL(request.url()).pathname.endsWith('/submitTask')) freshSubmits.push(request.url()); });
  await fresh.goto(origin + '/__handout');
  await fresh.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  await expect(fresh.getByTestId('handout-doc')).toContainText('Newly generated document');
  assert.deepEqual(await fresh.evaluate(() => probe.originals()), []);
  assert.deepEqual(freshSubmits, []);
  assert.deepEqual(await fresh.evaluate(() => probe.archive()), legacyArchive);
  await fresh.close();
  evidence.checks.push('concurrent server update preserves original editor input and CAS baseline; exit review exports exact text without submitting; fresh tab reads server, cache clear preserves legacy bytes');
  await page.evaluate(() => probe.select('save-course'));
  await expect(page.getByTestId('handout-doc')).toContainText('Editable summary');
  const saveSummary = page.locator('[data-hd-anchor="sum"]'); await saveSummary.hover();
  await saveSummary.locator('.hd-hover-actions .hd-act-edit').click();
  const privateText = '  尚未发布的讲义草稿  ';
  const draftUrl = origin + '/api/v1/editor-drafts/handout/67000%3Asum';
  const editorInput = page.getByTestId('handout-edit-input').locator('textarea');
  await editorInput.fill(privateText);
  const writesBeforeDraft = evidence.requests.filter(row => row.path.endsWith('/submitTask')).length;
  await page.getByTestId('editor-draft-save').click();
  await expect(page.getByTestId('editor-draft-actions').getByRole('status')).toBeVisible();
  const privateDraftResponse = await context.request.get(draftUrl);
  assert.equal(privateDraftResponse.headers()['cache-control'], 'private, no-store');
  const currentHandout = records.get(owner, 'handouts', 67000);
  const baseline = crypto.createHash('sha256').update(JSON.stringify([currentHandout.outlineJson, currentHandout.sectionsJson])).digest('hex');
  assert.deepEqual((await privateDraftResponse.json()).content, { fileId: docFile, baseline, block: { type: 'lead', text: privateText } });
  assert.equal(JSON.parse(records.get(owner, 'handouts', 67000).outlineJson).summary, 'Editable summary');
  assert.equal(evidence.requests.filter(row => row.path.endsWith('/submitTask')).length, writesBeforeDraft);
  const restored = await context.newPage();
  await restored.goto(origin + '/__handout'); await restored.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  await restored.evaluate(() => probe.select('save-course'));
  await expect(restored.getByTestId('handout-doc')).toContainText('Editable summary');
  const restoredSummary = restored.locator('[data-hd-anchor="sum"]'); await restoredSummary.hover();
  await restoredSummary.locator('.hd-hover-actions .hd-act-edit').click();
  const restoredInput = restored.getByTestId('handout-edit-input').locator('textarea');
  await expect(restoredInput).toHaveValue('Editable summary');
  await restoredInput.fill('Other current input');
  await expect(restored.getByTestId('editor-draft-restore')).toBeDisabled();
  await restoredInput.fill('Editable summary');
  await restored.getByTestId('editor-draft-restore').click();
  await expect(restoredInput).toHaveValue(privateText);
  await restored.close();
  evidence.checks.push('real handout editor saves private structured input byte-for-byte without a formal task; fresh tab restores only on demand and never replaces current input');
  const changedBody = { ...currentHandout, outlineJson: JSON.stringify({ ...JSON.parse(currentHandout.outlineJson), summary: 'Changed body with same file reference' }) };
  records.apply(owner, [{ id: crypto.randomUUID(), table: 'handouts', key: 67000, before: currentHandout, after: changedBody }]);
  assert.equal(records.get(owner, 'handouts', 67000).blob.$file, docFile);
  const changedVersion = await context.newPage();
  try {
    await changedVersion.goto(origin + '/__handout');
    await changedVersion.locator('body[data-ready="yes"]').waitFor({ timeout: 60_000 });
    await changedVersion.evaluate(() => probe.select('save-course'));
    await expect(changedVersion.getByTestId('handout-doc')).toContainText('Changed body with same file reference');
    const changedSummary = changedVersion.locator('[data-hd-anchor="sum"]');
    await changedSummary.hover();
    await changedSummary.locator('.hd-hover-actions .hd-act-edit').click();
    await expect(changedVersion.getByTestId('editor-draft-actions').getByRole('alert')).toBeVisible();
    await expect(changedVersion.getByTestId('editor-draft-restore')).toBeDisabled();
    await expect(changedVersion.getByTestId('handout-edit-input').locator('textarea')).toHaveValue('Changed body with same file reference');
    const existing = await (await context.request.get(draftUrl)).json();
    const stale = await context.request.put(draftUrl, { headers: { 'x-wangke-data-epoch': epoch }, data: {
      operationId: crypto.randomUUID(), expected: existing.revision, content: existing.content,
    } });
    assert.equal(stale.status(), 409);
    assert.equal((await stale.json()).error, 'editor_baseline_changed');
    assert.deepEqual(await (await context.request.get(draftUrl)).json(), existing);
    assert.equal(evidence.requests.filter(row => row.path.endsWith('/submitTask')).length, writesBeforeDraft);
  } finally {
    await changedVersion.close();
    records.apply(owner, [{ id: crypto.randomUUID(), table: 'handouts', key: 67000, before: changedBody, after: currentHandout }]);
  }
  evidence.checks.push('an unchanged file reference does not authorize a private draft after its structured body changes; restore and stale CAS both refuse without deleting the draft');
  await editorInput.fill('SUCCESSFUL COMPLETE SERVER EDIT');
  await page.getByTestId('handout-edit-save').click();
  await expect.poll(() => JSON.parse(records.get(owner, 'handouts', 67000).outlineJson).summary, { timeout: 30000 }).toBe('SUCCESSFUL COMPLETE SERVER EDIT');
  await expect.poll(() => page.evaluate(() => probe.originals().filter(row => row.kind === 'handoutSave').map(row => row.input.original.id)), { timeout: 30000 }).toEqual([50121]);
  assert.equal(await page.evaluate(() => probe.count()), 1, 'manual save verification does not write a handout projection to IndexedDB');
  await expect(page.getByTestId('handout-doc')).toContainText('SUCCESSFUL COMPLETE SERVER EDIT');
  await expect(page.getByTestId('handout-doc')).toContainText('Complete retained paragraph');
  assert.notEqual(records.get(owner, 'handouts', 67000).blob.$file, docFile);
  const editedDownloadWait = page.waitForEvent('download'); await page.getByTestId('handout-export').click();
  const editedDownload = await editedDownloadWait; const editedPath = path.join(directory, 'edited.docx'); await editedDownload.saveAs(editedPath);
  assert.equal(await page.evaluate(() => probe.count()), 1, 'downloading the current server DOCX does not recreate the disk projection');
  assert.match(strFromU8(unzipSync(fs.readFileSync(editedPath))['word/document.xml']), /SUCCESSFUL COMPLETE SERVER EDIT/);
  assert.deepEqual(await page.evaluate(() => probe.commands()), ['handout-edit-draft:50121:legacy']);
  evidence.checks.push('real Node executor uses no model; exact-key completion retires page draft and exports updated DOCX without writing a command or projection');
  await page.setViewportSize({ width: 1200, height: 1000 });
  await page.locator('[data-hd-anchor="sum"]').hover();
  await page.locator('[data-hd-anchor="sum"] .hd-hover-actions .hd-act-edit').click();
  await expect(page.getByTestId('handout-edit-input').locator('textarea')).toHaveValue('SUCCESSFUL COMPLETE SERVER EDIT');
  await page.evaluate(() => { probe.invalidate(); document.querySelector('[data-testid="handout-edit-save"]')?.click(); });
  await expect(page.getByTestId('handout-doc')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => probe.commands()), ['handout-edit-draft:50121:legacy']);
  assert.equal(evidence.requests.filter(row => row.path.endsWith('/submitTask')).length, beforeReview + 1, 'same-turn invalidated editor cannot submit');
  assert.equal(JSON.parse(records.get(owner, 'handouts', 67000).outlineJson).summary, 'SUCCESSFUL COMPLETE SERVER EDIT');
  assert.equal((await page.evaluate(() => probe.handles())).some(handle => handle.active || handle.refs || handle.listeners), false);
  const race = await context.newPage();
  race.on('pageerror', error => evidence.errors.push(error.message));
  const submitRequests = [];
  race.on('request', request => { if (new URL(request.url()).pathname.endsWith('/submitTask')) submitRequests.push(request.postData()); });
  await race.goto(origin + '/__handout');
  await race.locator('body[data-ready="yes"]').waitFor({ timeout: 60000 });
  await race.evaluate(() => probe.queueTwoSaves());
  await expect.poll(() => race.evaluate(() => probe.originals().find(row => row.kind === 'handoutSave')?.input.taskId), { timeout: 30000 }).toBeTruthy();
  const acceptedId = await race.evaluate(() => probe.originals().find(row => row.kind === 'handoutSave').input.taskId);
  assert.equal(submitRequests.length, 1);
  const raceReview = race.evaluate(() => probe.reviewExit());
  const raceDialog = race.getByTestId('confirm-dialog-danger');
  await expect(raceDialog).toContainText('尚未提交的讲义修改: 1');
  await expect(raceDialog).toContainText('未确认的讲义修改: 1');
  releaseHeldSave();
  assert.deepEqual(await race.evaluate(() => Promise.all(window.racingHandoutSaves)), ['completed', 'client_exit_review_open']);
  assert.equal(store.db.prepare('SELECT status FROM cloud_tasks WHERE id=?').get(acceptedId).status, 'completed');
  assert.equal(JSON.parse(records.get(owner, 'handouts', 67000).outlineJson).summary, 'ACCEPTED WHILE LEAVING');
  const raceArchiveEvent = race.waitForEvent('download');
  await raceDialog.getByTestId('logout-export-page').click();
  const raceArchive = JSON.parse(fs.readFileSync(await (await raceArchiveEvent).path(), 'utf8'));
  assert.deepEqual(raceArchive.page.map(row => row.kind), ['handoutQueuedSave']);
  assert.equal(raceArchive.page[0].input.raw.block.text, '  QUEUED WHILE LEAVING  ');
  assert.equal(raceArchive.page[0].input.operationId, undefined);
  await raceDialog.getByTestId('confirm-dialog-cancel').click();
  await raceReview;
  assert.equal(submitRequests.length, 1);
  await race.close();
  evidence.checks.push('a real accepted handout edit finishes during sign-out review; the second save has no operation ID or network dispatch and exports its original whitespace');
  assert.equal(evidence.requests.some(item => /recordsPage/.test(item.path) || /"kind":"records"|"kind":"collectionPage"/.test(item.body ?? '')), false);
  assert.deepEqual(evidence.wireLeaks, []); assert.deepEqual(evidence.errors, []);
  evidence.checks.push('terminal account invalidation rejects same-turn save, releases document models, and preserves the historical disk original; no global record request or unrelated body on WS');
  await page.evaluate(() => probe.stop()); evidence.passed = true;
  console.log('PASS handout demand:', directory, evidence.checks);
} finally {
  releaseHeldSave();
  fs.writeFileSync(path.join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2));
  await context?.close(); await browser?.close(); await web?.close(); await runner?.close(); store?.close(); await app.close();
  if (!evidence.passed) console.error('Handout evidence:', directory);
}
