/** Real API/Remote/IDB: no local catalog authority, runtime rebuild and recovery retention. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'account-lifecycle-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory,
  FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'bootstrap-secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite') });
let web, browser, context, store;
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = `
import {startCloud,clearCloudLocalData,flushCloud,readRecordKeys,useCloudSync} from '/src/cloud/sync.ts';
import {db,useCloudDatabase} from '/src/store/db.ts';
import {markCloudApply} from '/src/cloud/cache.ts';
import {cloud} from '/src/cloud/state.ts';
import {serverRuntime,disposeServerRuntime,isCurrentServerRuntime} from '/src/client/bootstrap.ts';
import {accountLifecycle,accountLifetime} from '/src/client/account-lifecycle.ts';
import {pluginCatalogSource,refreshPlugins,pluginCatalogDiagnostics} from '/src/plugins/catalog.ts';
import {assertPluginAvailable} from '/src/plugins/availability.ts';
import {useChatNotifications} from '/src/store/chatNotifications.ts';
import {useLibraryNavigation} from '/src/store/libraryNavigation.ts';
import {useSettings} from '/src/store/settings.ts';
import {clearRebuildableBrowserCaches,readBrowserDraftArchive} from '/src/cloud/browser-storage.ts';
import {discardPreferenceIntent,flushPreferences,inspectPreferenceCommand,isActivePreferenceCommand,readCurrentPreferenceOriginals} from '/src/cloud/preferences.ts';
import {readDeviceToggle,writeAssistantPosition,writeAssistantSize,readAssistantPosition,readAssistantSize} from '/src/utils/device-preferences.ts';
import {getCourseFile} from '/src/store/fileStore.ts';
import {readPrivateRecord} from '/src/client/private-records.ts';
import {serverClient} from '/src/api/serverClient.ts';
import {enqueueResourceCommand} from '/src/client/resource-commands.ts';
import {learningEdit,queueLearning} from '/src/client/learning.ts';
import {submitCloudTask} from '/src/cloud/tasks.ts';
import {readPageOriginals} from '/src/client/page-originals.ts';
import {dataGeneration} from '/src/client/data-generation.ts';
import {beginExitReview} from '/src/client/exit-review.ts';
import {currentRecordHead} from '/src/client/record-head.ts';
import {encodeRecoveryValue} from '/src/cloud/recovery-export.ts';
const beforeLogin={theme:useSettings.getState().theme,lang:useSettings.getState().uiLanguage};
await startCloud(window.fixtureOwner,{epoch:window.fixtureEpoch});
let updates=0,stop=pluginCatalogSource.subscribe(()=>updates++);
let quizRoot;
window.probe={snapshot:pluginCatalogSource.getSnapshot,diagnostics:pluginCatalogDiagnostics,beforeLogin,
  async showQuiz(pick = -1){
    const [{createElement}, {createRoot}, {default: QuizCard}] = await Promise.all([import('react'), import('react-dom/client'), import('/src/components/QuizCard.tsx')]);
    if (!quizRoot) {
      const node = document.createElement('div'); document.body.append(node); quizRoot = createRoot(node);
    }
    quizRoot.render(createElement(QuizCard, {quiz:{questions:[{stem:'Fixture response',type:'freeform',options:[],answer:'Reference'}]}, picks:[pick], onAnswer:()=>{}, pageDraftKey:'plugin-draft:quiz:account-fixture'}));
  },
  hideQuiz(){quizRoot?.unmount();quizRoot=undefined;},
  quizDraft(){return readPageOriginals(accountLifecycle.current()).find(row=>row.kind==='quizDraft')?.input.data;},
  async preferenceBoundary(){
    const operationId='preferences-retired-same-generation';
    const original={operationId,request:{operationId,epoch:window.fixtureEpoch,changes:[{key:'theme',expected:null,value:'dark'}]},state:'queued'};
    await db.table('_cloudMeta').put({id:'preferences-command:'+operationId,value:original});
    const legacyPreferences=db.table('preferences');
    await db.transaction('rw',legacyPreferences,async()=>{
      markCloudApply(); await legacyPreferences.put({id:'uiLanguage',value:'zh-CN'});
    });
    await startCloud(window.fixtureOwner,{epoch:window.fixtureEpoch});
    await flushPreferences();
    const detail=await inspectPreferenceCommand(operationId);
    let denied=false;
    try { discardPreferenceIntent(detail); } catch (error) { denied=error.message; }
    const themeBefore=useSettings.getState().theme;
    useSettings.getState().update({uiLanguage:'en-US',fontScale:'xlarge'});
    await flushPreferences();
    const confirmed=(await (await serverRuntime(cloud.userId)).read({kind:'preferences'})).value.values;
    return {themeBefore,confirmed,receipt:detail.receipt.status,denied,active:isActivePreferenceCommand(operationId),
      original:detail.command,legacy:await db.table('preferences').toArray()};
  },
  async reset(){const before=await serverRuntime(cloud.userId),lifetime=accountLifetime(cloud.userId);disposeServerRuntime();const after=await serverRuntime(cloud.userId);return {same:before===after,oldCurrent:isCurrentServerRuntime(before),oldLifetime:lifetime.current(),newCurrent:isCurrentServerRuntime(after)};},
  async databaseRoundtrip(){const before=accountLifetime(cloud.userId);useCloudDatabase('temporary-other-account');useCloudDatabase(cloud.userId);await db.open();return {oldCurrent:before.current(),newCurrent:accountLifetime(cloud.userId).current()};},
  navigationLifetime(){
    const owner = cloud.userId;
    useChatNotifications.getState().bindOwner(owner);
    useChatNotifications.getState().complete(987);
    useLibraryNavigation.getState().setFolderHistory(() => ({entries:['private-file-id'], index:0}));
    const before={notification:useChatNotifications.getState().unreadIds,folders:useLibraryNavigation.getState().folderHistory.entries};
    disposeServerRuntime();
    return {before, after:{notification:useChatNotifications.getState().unreadIds,folders:useLibraryNavigation.getState().folderHistory.entries}};
  },
  async offline(){localStorage.setItem('wangke:local-plugin-layout:v2','{"apiVersion":2,"instances":[],"placements":[]}');cloud.enabled=false;disposeServerRuntime();try{await assertPluginAvailable('flashcards');return 'WRONGLY_AVAILABLE';}catch(e){return e.message;}},
  async restart(){await startCloud(window.fixtureOwner,{epoch:window.fixtureEpoch});},
  async withoutAuthEpoch(courseId){
    await startCloud(window.fixtureOwner, { initialLanguage: 'en-US' });
    const course = await readPrivateRecord('videos', courseId);
    await flushCloud();
    useSettings.getState().update({ fontScale: 'xlarge' });
    await flushPreferences();
    const denied = invoke => invoke().then(() => 'unexpected_write', error => error.code ?? error.message);
    return {
      course: course?.name,
      preferenceError: (await import('/src/cloud/preferences.ts')).usePreferenceSaveStatus.getState().error,
      bot: await denied(() => serverClient.createThread('No write authority', {}, accountLifecycle.current())),
      resource: await denied(() => enqueueResourceCommand({ kind: 'recordReadingPosition', courseId, unit: 1, positionAt: Date.now() })),
      learning: await denied(() => queueLearning([learningEdit({kind:'conversationSession',expected:null,value:{id:43,videoId:courseId,title:'Do not create',createdAt:1}})], ['session:43'])),
      task: await denied(() => submitCloudTask('chat', 'session:43', {})),
    };
  },
  async seedOriginal(id,serverId){
    await db.transaction('rw',db.files,async()=>{markCloudApply();await db.files.put({id,blob:new Blob([new Uint8Array([0,128,255])])});});
    await db.table('_cloudMeta').put({id:'session-queue:legacy-file-original',record:{state:'uncertain',item:{attachments:[{id,serverId}]}}});
  },
  async original(id){return [...new Uint8Array(await (await db.files.get(id)).blob.arrayBuffer())];},
  async fileViews(id){
    const [course, wire, file] = await Promise.all([readPrivateRecord('videos',id),readRecordKeys('files',[id]),getCourseFile(id)]);
    return {course:course?.name, wire:wire[0]?.blob?.$file ?? null, text:file ? await file.text() : null};
  },
  async acceptCurrentEpoch(){await db.table('_cloudMeta').put({id:'records-epoch',value:'older-projection-generation'});await flushCloud();},
  async stageBeforeReconnect(courseId){
    const runtime=await serverRuntime(cloud.userId), lifetime=accountLifecycle.current();
    const blob=new Blob([new Uint8Array([0,128,255])]);
    const release=beginExitReview(lifetime);
    try {
      const upload=await enqueueResourceCommand({kind:'upload',projectId:'never-submitted',path:'original.bin',size:3,contentType:'application/octet-stream'},blob)
        .then(()=> 'unexpected_upload',error=>error.code ?? error.message);
      useSettings.getState().update({theme:'dark'});
      await queueLearning([learningEdit({kind:'conversationSession',expected:null,value:{id:44,videoId:courseId,title:'  unsent learning original  ',createdAt:1}})], ['session:44']);
      const task=await submitCloudTask('chat','session:44',{sessionId:44,text:'  unsent task original  '})
        .then(()=> 'unexpected_task',error=>error.code ?? error.message);
      return {upload,task};
    } finally { release(); window.reconnectRuntime=runtime; }
  },
  async reconnectState(){
    const lifetime=accountLifecycle.current();
    const head=currentRecordHead(window.reconnectRuntime);
    const originals=await encodeRecoveryValue({preferences:readCurrentPreferenceOriginals(lifetime),page:readPageOriginals(lifetime)});
    return {epoch:dataGeneration(lifetime),head:head?.epoch,syncedAt:useCloudSync.getState().syncedAt,originals};
  },
  async browserStorage(){
    localStorage.setItem('wangke-settings','preserved old settings');
    localStorage.setItem('wangke-cloud-settings-'+cloud.userId,'preserved old account settings');
    localStorage.setItem('wangke:rail-collapsed','1');
    localStorage.setItem('wangke-model-list','old provider discovery cache');
    writeAssistantPosition({right:2,bottom:0.5,account:'must-not-survive'});
    writeAssistantSize({width:640,height:400,privateText:'must-not-survive'});
    localStorage.setItem('deepstudent-chat-notifications','old notification');
    sessionStorage.setItem('wangke-library-navigation','old path');
    sessionStorage.setItem('plugin-draft:fixture','private draft');
    useSettings.setState({bilibiliCookie:'must-not-hit-disk'});
    const cached = new Blob(['rebuildable bytes']);
    await db.table('_fileCache').put({id:'cached',blob:cached});
    await db.table('_fileCacheMeta').put({id:'cached',size:cached.size,usedAt:1});
    await db.table('_cloudMeta').bulkPut([
      {id:'handout-edit-draft:fixture',value:{blob:new Blob([new Uint8Array([0,128,255])])}},
      {id:'library-import',value:{deviceSettings:'excluded legacy settings'}},
    ]);
    await Promise.all(['wasm-runtime','app-demand-assets','unrelated-app'].map(name => caches.open(name)));
    await clearRebuildableBrowserCaches();
    const {value} = await readBrowserDraftArchive();
    return {rows:await db.table('_fileCache').count(),meta:await db.table('_fileCacheMeta').count(),
      prefs:[localStorage.getItem('wangke-settings'),localStorage.getItem('wangke-cloud-settings-'+cloud.userId),localStorage.getItem('wangke:rail-collapsed')],
       retired:[localStorage.getItem('deepstudent-chat-notifications'),sessionStorage.getItem('wangke-library-navigation'),localStorage.getItem('wangke-model-list')],
       device:{rail:readDeviceToggle('railCollapsed'),position:readAssistantPosition(),size:readAssistantSize(),raw:localStorage.getItem('wangke-study-assistant-position')},
      draft:sessionStorage.getItem('plugin-draft:fixture'),keys:await caches.keys(),value};
  },
  async refreshAfterReset(){const runtime=await serverRuntime(cloud.userId),model=runtime.catalog(),original=model.refresh;model.refresh=()=>{};const pending=refreshPlugins().then(()=> 'WRONGLY_COMPLETED',error=>error.message);disposeServerRuntime();model.refresh=original;return pending;},
  async preserve(){stop();disposeServerRuntime();
    sessionStorage.setItem('plugin-draft:fixture','original plugin draft');
    await db.table('_cloudMeta').put({id:'draft-original',value:{blob:new Blob(['original upload bytes'])}});
    await db.table('_learningCommands').add({operationId:'original-id',state:'conflict',request:{operationId:'original-id',edits:[]}});
    await db.table('_cloudOutbox').add({id:'original-mutation',transaction:'original-transaction',table:'files',key:'original-file',after:{blob:new Blob(['original journal bytes'])}});
    await db.table('_historyTransactions').put({id:'original-evidence',rows:[{id:'original-history-operation'}]});
    await clearCloudLocalData();
    return {draft:await (await db.table('_cloudMeta').get('draft-original')).value.blob.text(),
      journal:(await db.table('_learningCommands').toArray()).map(row=>row.operationId),
      original:await (await db.table('_cloudOutbox').where('transaction').equals('original-transaction').first()).after.blob.text(),
      history:(await db.table('_historyTransactions').get('original-evidence')).rows[0].id,
      pluginDraft:sessionStorage.getItem('plugin-draft:fixture'),preferences:await db.table('preferences').count()};},
};document.body.dataset.ready='true';`;
  // A separate document uses the production session watcher with real cookies.
  const historyFixture = `
import {serverClient} from '/src/api/serverClient.ts';
import {createElement,Fragment} from 'react';
import {createRoot} from 'react-dom/client';
import {cloud} from '/src/cloud/state.ts';
import {accountLifetime} from '/src/client/account-lifecycle.ts';
import {watchBrowserSession} from '/src/cloud/session-boundary.ts';
import {stopCloud} from '/src/cloud/sync.ts';
import {logoutCloud} from '/src/cloud/logout.ts';
import {FeedbackHost} from '/src/ui/feedback.tsx';
watchBrowserSession(stopCloud);
const session = await serverClient.session();
if (session.authenticated && session.user) {
  const lifetime = accountLifetime(session.user.id);
  cloud.enabled = true;
  cloud.userId = session.user.id;
  createRoot(document.body).render(createElement(Fragment, null,
    createElement('p', null, 'Private view'),
    createElement('button', {id:'request-exit', onClick:()=>{
      document.body.removeAttribute('data-exit-error');
      void logoutCloud().catch(error=>document.body.dataset.exitError=error.message);
    }}, 'Review logout'),
    createElement(FeedbackHost)));
  window.addEventListener('pagehide', event => {
    sessionStorage.setItem('test:pagehide-persisted', String(event.persisted));
    if (event.persisted) sessionStorage.setItem('test:page-parked', String(document.documentElement.style.display === 'none'));
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) sessionStorage.setItem('test:page-restored', String(!lifetime.current() && document.documentElement.style.display === 'none'));
  });
} else document.body.textContent = 'Authentication required';
document.body.dataset.ready = 'true';`;
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'account-lifecycle-fixture', resolveId: id => id === '/__account.js' ? '\0account-fixture' : id === '/__auth-history.js' ? '\0auth-history-fixture' : undefined,
      load: id => id === '\0account-fixture' ? fixture : id === '\0auth-history-fixture' ? historyFixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => {
        if (req.url === '/__auth-history') {
          res.setHeader('Content-Type', 'text/html');
          return res.end('<body><script type="module" src="/__auth-history.js"></script></body>');
        }
        if (req.url === '/__public-history') {
          res.setHeader('Content-Type', 'text/html');
          return res.end('<body>Public view</body>');
        }
        if (req.url !== '/__account') return next(); res.setHeader('Content-Type', 'text/html');
        res.end('<body><script type="module" src="/__account.js"></script></body>');
      }); } }], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen();
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  if (process.env.BROWSER === 'webkit') context = await webkit.launchPersistentContext(path.join(directory, 'webkit-profile'), { headless: true });
  else { browser = await chromium.launch({ channel: 'chromium', headless: true, ignoreDefaultArgs: ['--disable-back-forward-cache'] }); context = await browser.newContext(); }
  assert.equal((await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: 'account-lifecycle-password-123' } })).status(), 201);
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password: 'account-lifecycle-password-123' } });
  assert.equal(login.status(), 200);
  const { user: { id: owner }, epoch } = await login.json();
  const upload = await context.request.post(`${origin}/api/v1/files`, { headers: { 'x-wangke-data-epoch': epoch,
    'content-type': 'application/octet-stream', 'x-file-name': 'rebuild-fixture.txt', 'x-file-mime': 'text/plain' }, data: Buffer.from('only from server') });
  assert.equal(upload.status(), 201);
  const { id: serverFile } = await upload.json();
  const fileKey = 'cache-rebuild-material';
  store = new DatabaseStore(path.join(directory, 'db.sqlite'), path.join(directory, 'files/system-files'));
  const records = new CloudRecords(store);
  const fileRow = { id: fileKey, blob: { $file: serverFile, type: 'text/plain' } };
  records.apply(owner, [
    { id: 'cache-rebuild-course', table: 'videos', key: fileKey, before: null, after: { id: fileKey, name: 'Cache rebuild', kind: 'material', createdAt: 1 } },
    { id: 'cache-rebuild-file', table: 'files', key: fileKey, before: null, after: fileRow },
  ]);
  await context.addInitScript(({owner,epoch}) => {
    window.fixtureOwner = owner; window.fixtureEpoch = epoch;
    localStorage.setItem('wangke-settings', JSON.stringify({ version: 5, state: { theme: 'dark', uiLanguage: 'en-US' } }));
  }, { owner, epoch });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/__account`);
  await page.locator('body[data-ready="true"]').waitFor({ state: 'attached', timeout: 30000 }).catch(error => {
    throw new Error(`Account fixture did not start: ${errors.join('; ')}`, { cause: error });
  });
  assert.deepEqual(await page.evaluate(() => probe.beforeLogin), { theme: 'auto', lang: 'auto' });
  const writesWithoutEpoch = [];
  const observeMissingEpoch = request => {
    const url = new URL(request.url());
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method()) || url.pathname === '/api/clientRuntime/read') return;
    writesWithoutEpoch.push(`${request.method()} ${url.pathname}`);
  };
  const commandsBefore = store.db.prepare('SELECT COUNT(*) AS total FROM client_commands WHERE owner_id=?').get(owner).total;
  page.on('request', observeMissingEpoch);
  assert.deepEqual(await page.evaluate(id => probe.withoutAuthEpoch(id), fileKey), {
    course: 'Cache rebuild', preferenceError: 'Error: records_generation_changed', bot: 'records_generation_changed',
    resource: 'records_generation_changed', learning: 'records_generation_changed', task: 'records_generation_changed',
  });
  page.off('request', observeMissingEpoch);
  assert.deepEqual(writesWithoutEpoch, []);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS total FROM client_commands WHERE owner_id=?').get(owner).total, commandsBefore);
  assert.deepEqual(await page.evaluate(() => probe.preferenceBoundary()), {
    themeBefore: 'auto', confirmed: { fontScale: 'xlarge', uiLanguage: 'en-US' }, receipt: 'missing', denied: 'client_account_changed', active: false,
    original: { operationId: 'preferences-retired-same-generation', request: { operationId: 'preferences-retired-same-generation', epoch, changes: [{ key: 'theme', expected: null, value: 'dark' }] }, state: 'queued' },
    legacy: [{ id: 'uiLanguage', value: 'zh-CN' }],
  });
  await page.waitForFunction(() => probe.snapshot().status === 'ready');
  assert.deepEqual(await page.evaluate(() => probe.reset()), { same: false, oldCurrent: false, oldLifetime: false, newCurrent: true });
  await page.waitForFunction(() => probe.snapshot().status === 'ready');
  assert.equal(await page.evaluate(() => probe.refreshAfterReset()), 'plugin_session_changed');
  await page.waitForFunction(() => probe.snapshot().status === 'ready');
  assert.deepEqual(await page.evaluate(() => probe.databaseRoundtrip()), { oldCurrent: false, newCurrent: true });
  await page.waitForFunction(() => probe.snapshot().status === 'ready');
  assert.equal(await page.evaluate(() => probe.offline()), 'client_unauthenticated');
  await page.waitForFunction(() => probe.snapshot().status === 'error');
  assert.equal(await page.evaluate(() => probe.snapshot().data), undefined, 'local layout never becomes an authoritative fallback');
  await page.evaluate(() => probe.restart());
  await page.waitForFunction(() => probe.snapshot().status === 'ready');
  const quizOriginal = '  exact quiz original  ';
  await page.evaluate(() => {
    sessionStorage.setItem('plugin-draft:quiz:account-fixture','{"0":"old original"}');
    return probe.showQuiz();
  });
  const quizInput = page.getByTestId('quiz-card').locator('textarea');
  await quizInput.fill(quizOriginal);
  assert.deepEqual(await page.evaluate(() => probe.quizDraft()), { 0: quizOriginal });
  await page.evaluate(() => { probe.hideQuiz(); });
  await page.evaluate(() => probe.showQuiz());
  assert.equal(await quizInput.inputValue(), quizOriginal);
  await page.evaluate(() => probe.showQuiz({ answer: 'a different confirmed answer' }));
  await page.getByTestId('quiz-explain').waitFor();
  assert.deepEqual(await page.evaluate(() => probe.quizDraft()), { 0: quizOriginal });
  await page.evaluate(answer => probe.showQuiz({ answer }), quizOriginal);
  await page.waitForFunction(() => probe.quizDraft() === undefined);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('plugin-draft:quiz:account-fixture')), '{"0":"old original"}');
  await page.evaluate(() => probe.hideQuiz());
  assert.deepEqual(await page.evaluate(() => probe.navigationLifetime()), {
    before: { notification: [987], folders: ['private-file-id'] }, after: { notification: [], folders: [null] },
  });
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('deepstudent-chat-notifications'), sessionStorage.getItem('wangke-library-navigation')]), [null, null]);
  await page.evaluate(() => probe.restart());
  await page.evaluate(({id,serverId}) => probe.seedOriginal(id,serverId), { id: fileKey, serverId: serverFile });
  const { value, ...local } = await page.evaluate(() => probe.browserStorage());
  assert.deepEqual(local, { rows: 0, meta: 0, prefs: ['preserved old settings', 'preserved old account settings', '1'], retired: [null, null, null],
    device: { rail: true, position: { right: 1, bottom: 0.5 }, size: { width: 640, height: 400 }, raw: '{"right":1,"bottom":0.5}' },
    draft: 'private draft', keys: ['unrelated-app'] });
  assert.equal(value.format, 'wangke-browser-drafts-v1');
  assert.deepEqual(value.originals.map(row => row.id), ['handout-edit-draft:fixture', 'session-queue:legacy-file-original'], 'migration snapshot is not exported');
  assert.deepEqual(Buffer.from(value.originals[0].value.blob.$blob, 'base64'), Buffer.from([0, 128, 255]));
  assert.deepEqual(value.files.map(row => [row.id, ...Buffer.from(row.blob.$blob, 'base64')]), [[fileKey, 0, 128, 255]], 'a server ID does not exclude local original bytes from export');
  assert.equal((await context.request.get(`${origin}/api/v1/cloud/config`)).status(), 200);
  const getFreshFile = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/files/${serverFile}` && response.status() === 200);
  const reread = await page.evaluate(id => probe.fileViews(id), fileKey);
  assert.deepEqual(reread, { course: 'Cache rebuild', wire: serverFile, text: 'only from server' });
  assert.match((await getFreshFile).headers()['cache-control'], /\bno-store\b/);
  assert.deepEqual(await page.evaluate(id => probe.original(id), fileKey), [0, 128, 255], 'same-key online read cannot overwrite original');
  records.apply(owner, [{ id: 'cache-rebuild-file-delete', table: 'files', key: fileKey, before: fileRow, after: null }]);
  assert.deepEqual(await page.evaluate(id => probe.fileViews(id), fileKey), { course: 'Cache rebuild', wire: null, text: null }, 'tombstone does not fall back to local original');
  await page.evaluate(() => probe.acceptCurrentEpoch());
  assert.deepEqual(await page.evaluate(id => probe.original(id), fileKey), [0, 128, 255], 'projection generation rollover preserves original bytes');
  // Freeze originals before simulating offline: WebKit can reject local Blob
  // reads under Playwright's offline network emulation, unrelated to dispatch.
  assert.deepEqual(await page.evaluate(id => probe.stageBeforeReconnect(id), fileKey), {
    upload: 'resource_pending', task: 'client_exit_review_open',
  });
  const beforeReconnect = await page.evaluate(() => probe.reconnectState());
  assert.equal(beforeReconnect.epoch, epoch);
  assert.equal(beforeReconnect.originals.preferences.length, 1);
  const { page: staged } = beforeReconnect.originals;
  assert.deepEqual(staged.map(item => item.kind).sort(), ['learningQueued', 'resourceQueued', 'taskAdmission']);
  const stagedUpload = staged.find(item => item.kind === 'resourceQueued').input;
  assert.equal(stagedUpload.sent, false);
  assert.deepEqual(Buffer.from(stagedUpload.blob.$blob, 'base64'), Buffer.from([0, 128, 255]));
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  const nextEpoch = randomUUID();
  store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(nextEpoch);
  const reconnectWrites = [];
  const observeReconnect = request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && pathname !== '/api/clientRuntime/read')
      reconnectWrites.push(`${request.method()} ${pathname}`);
  };
  const writes = () => ['client_commands', 'cloud_tasks', 'resource_workflows', 'files'].map(table => store.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n);
  const beforeWrites = writes();
  page.on('request', observeReconnect);
  await context.setOffline(false);
  await page.waitForFunction(async ({ nextEpoch, syncedAt }) => {
    const state = await probe.reconnectState();
    return state.head === nextEpoch && state.syncedAt > syncedAt;
  }, { nextEpoch, syncedAt: beforeReconnect.syncedAt });
  await page.evaluate(() => probe.acceptCurrentEpoch());
  const afterReconnect = await page.evaluate(() => probe.reconnectState());
  page.off('request', observeReconnect);
  assert.equal(afterReconnect.epoch, epoch, 'reconnect and record head cannot grant a new write epoch');
  assert.deepEqual(afterReconnect.originals, beforeReconnect.originals, 'reconnect must preserve all frozen originals');
  assert.deepEqual(reconnectWrites, []);
  assert.deepEqual(writes(), beforeWrites);
  assert.deepEqual(await page.evaluate(id => probe.original(id), fileKey), [0, 128, 255]);
  const retained = await page.evaluate(() => probe.preserve());
  assert.deepEqual(retained, { draft: 'original upload bytes', journal: ['original-id'], original: 'original journal bytes', history: 'original-history-operation', pluginDraft: 'original plugin draft', preferences: 0 });
  assert.deepEqual(await page.evaluate(id => probe.original(id), fileKey), [0, 128, 255], 'post-reset cleanup preserves original bytes');
  // Explicitly drive both persisted events as well; automatic browser runners
  // can decline BFCache independently of the application's event handling.
  const eventProbe = await context.newPage();
  await eventProbe.goto(`${origin}/__auth-history`);
  await eventProbe.getByText('Private view', { exact: true }).waitFor();
  assert.equal(await eventProbe.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    return sessionStorage.getItem('test:page-parked');
  }), 'true');
  await eventProbe.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await eventProbe.waitForFunction(() => sessionStorage.getItem('test:page-restored') === 'true' && document.documentElement.style.display !== 'none');
  await eventProbe.getByText('Private view', { exact: true }).waitFor();
  await eventProbe.close();
  const parked = await context.newPage(), observer = await context.newPage();
  for (const tab of [parked, observer]) {
    tab.on('pageerror', error => errors.push(error.message));
    await tab.goto(`${origin}/__auth-history`);
    await tab.getByText('Private view', { exact: true }).waitFor();
  }
  await parked.goto(`${origin}/__public-history`);
  const parkedState = await parked.evaluate(() => ({
    eligibleAtHide: sessionStorage.getItem('test:pagehide-persisted'),
    parked: sessionStorage.getItem('test:page-parked'),
  }));
  const sender = await context.newPage();
  await sender.goto(`${origin}/__auth-history`);
  const exit = async () => {
    await sender.locator('#request-exit').click();
    await sender.getByTestId('confirm-dialog-confirm').click();
  };
  const malformed = route => route.fulfill({ status: 200, json: { ignored: true } });
  await sender.route('**/api/v1/auth/logout', malformed);
  await exit();
  await sender.locator('body[data-exit-error="protocol_logout_unconfirmed"]').waitFor({ state: 'attached' });
  await sender.getByText('Private view', { exact: true }).waitFor();
  await observer.getByText('Private view', { exact: true }).waitFor();
  assert.equal((await context.request.get(`${origin}/api/v1/cloud/config`)).status(), 200, 'no false logout on a malformed acknowledgement');
  await sender.unroute('**/api/v1/auth/logout', malformed);
  await exit();
  await sender.getByText('Authentication required', { exact: true }).waitFor();
  await observer.getByText('Authentication required', { exact: true }).waitFor();
  await parked.goBack({ waitUntil: 'commit' });
  await parked.getByText('Authentication required', { exact: true }).waitFor();
  const history = await parked.evaluate(() => ({
    restored: sessionStorage.getItem('test:page-restored'),
    reasons: performance.getEntriesByType('navigation')[0]?.notRestoredReasons?.toJSON(),
  }));
  assert.ok(parkedState.eligibleAtHide === 'true' || parkedState.eligibleAtHide === 'false');
  if (parkedState.eligibleAtHide === 'true') assert.equal(parkedState.parked, 'true');
  if (history.restored !== null || process.env.REQUIRE_NATIVE_BFCACHE === '1') {
    assert.equal(parkedState.parked, 'true');
    assert.equal(history.restored, 'true', 'native restore must hide private DOM and invalidate its original lifetime before reload');
  }
  console.log(history.restored === 'true' ? 'Native BFCache restored and reauthenticated:' : 'Ordinary history return; synthetic persisted events checked separately:', JSON.stringify({ ...parkedState, ...history }));
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(directory, 'evidence.json'), JSON.stringify({ retained, writesWithoutEpoch,
    reconnect: { writes: reconnectWrites, preserved: ['preference', ...staged.map(item => item.kind)], oldWriteEpochPinned: true },
    cacheReread: { course: reread.course, bytes: reread.text, original: [0, 128, 255] }, history: { ...parkedState, ...history }, errors }, null, 2));
  console.log(`PASS account lifecycle, original retention, logout acknowledgement, cross-tab logout and history return (${directory})`);
} finally { await context?.close(); await browser?.close(); await web?.close(); store?.db.close(); await app.close(); }
