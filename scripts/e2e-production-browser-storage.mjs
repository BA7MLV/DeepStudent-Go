/** Existing dist only: tsx scripts/e2e-production-browser-storage.mjs
 * BROWSER=chromium|webkit limits the run; REQUIRE_NATIVE_BFCACHE=1 requires
 * a trusted Chromium native restore, not just successful ordinary navigation.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, request, webkit } from 'playwright';
import { preview } from 'vite';

const root = fileURLToPath(new URL('../apps/web', import.meta.url));
const dist = path.join(root, 'dist');
const engines = { chromium, webkit };
const selected = process.env.BROWSER ? [process.env.BROWSER] : Object.keys(engines);
const requireNative = process.env.REQUIRE_NATIVE_BFCACHE === '1';
assert.ok(selected.every(name => Object.hasOwn(engines, name)), 'BROWSER must be chromium or webkit');
assert.ok(!requireNative || selected.includes('chromium'), 'native BFCache gate requires Chromium');
assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'requires an existing production apps/web/dist');

function artifactIdentity() {
  const files = fs.readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.relative(dist, path.join(entry.parentPath, entry.name))).sort();
  const hash = createHash('sha256');
  for (const file of files) {
    const digest = createHash('sha256').update(fs.readFileSync(path.join(dist, file))).digest('hex');
    hash.update(JSON.stringify([file, digest]) + '\n');
  }
  return { files: files.length, sha256: hash.digest('hex') };
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'production-browser-storage-'));
const evidencePath = path.join(directory, 'evidence.json');
const evidence = { distBefore: artifactIdentity(), requireNative, browsers: [],
  scope: 'Loopback Vite preview, bundled browser engines, disposable SQLite/profile; not deployed or physical Safari evidence.' };
const publicPath = '/__browser-storage-public';
const sessionPath = '/api/v1/auth/session';
const courseId = 'p5-storage-material';
const title = 'P5 private fixture material.md';
const otherTitle = 'P5 other account material.md';
const otherOwner = randomUUID();
const fileText = 'P5 confirmed server markdown bytes';
const password = `browser-storage-${randomUUID()}`;
const dbPath = path.join(directory, 'db.sqlite');
const filesDir = path.join(directory, 'files');
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory,
  FILES_DIR: filesDir, BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });

const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const { receiveFile } = await import('../apps/api/src/cloud/files.ts');
const app = buildServer({ dbPath });
let web, browser, context, store, sessionHold;

function holdSession(skip = 0) {
  assert.equal(sessionHold, undefined);
  const pending = [];
  const { promise: hit, resolve } = Promise.withResolvers();
  const release = () => {
    if (sessionHold?.release !== release) return;
    sessionHold = undefined;
    for (const next of pending) next();
  };
  sessionHold = { release, add(next) { if (skip > 0) { skip--; next(); } else { pending.push(next); resolve(); } } };
  return { hit, release, count: () => pending.length };
}

function isEndpoint(url, pathname) { return new URL(url).pathname === pathname; }
function privateView(page) { return page.getByText(title, { exact: true }).first(); }
function loginView(page) { return page.locator('main[data-step="login"]'); }

async function openLibrary(context, origin) {
  const page = await context.newPage();
  await page.goto(`${origin}/#/library`);
  await privateView(page).waitFor().catch(async error => {
    throw new Error(`Private fixture view missing at ${new URL(page.url()).hash}: ${(await page.locator('body').innerText()).slice(0, 600)}`, { cause: error });
  });
  return page;
}

function installHistoryProbe({ title, otherTitle }) {
  if (window !== window.top || location.pathname !== '/') return;
  const key = 'test:p5-history-events';
  const realm = crypto.randomUUID();
  const sample = () => {
    const marker = [...document.querySelectorAll('#root *')].find(node => node.textContent === title && !node.children.length);
    const shell = document.querySelector('[data-testid="nav-rail-account"]');
    const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    return { markerPresent: !!marker, markerVisible: visible(marker), shellPresent: !!shell, shellVisible: visible(shell),
      documentHidden: document.documentElement?.style.display === 'none' };
  };
  const capture = phase => event => {
    const events = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    events.push({ type: event.type, phase, trusted: event.isTrusted, persisted: event.persisted, realm, ...sample() });
    sessionStorage.setItem(key, JSON.stringify(events));
  };
  // Capture native pageshow before any app listener can hide or navigate.
  for (const event of ['pagehide', 'pageshow']) window.addEventListener(event, capture('before'), true);
  let bootExposed = false;
  const observer = new MutationObserver(() => {
    const current = sample();
    const other = [...document.querySelectorAll('#root *')].find(node => node.textContent === otherTitle && !node.children.length);
    bootExposed ||= current.markerVisible || current.shellVisible || (!!other?.getClientRects().length && getComputedStyle(other).visibility === 'visible');
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  window.__p5History = { realm, sample, bootExposed: () => bootExposed,
    arm() {
      observer.disconnect();
      sessionStorage.removeItem(key);
      // Register after production boot so this sample is after its handlers.
      for (const event of ['pagehide', 'pageshow']) window.addEventListener(event, capture('after'));
    } };
}

function readHistory(page) {
  return page.evaluate(() => JSON.parse(sessionStorage.getItem('test:p5-history-events') ?? '[]'));
}

async function armHistory(page) { return page.evaluate(() => {
  const { realm, sample, arm } = window.__p5History;
  arm();
  return { realm, ...sample() };
}); }

async function checkFreshAuth(page, previous, trigger, authenticated, report, destination = privateView(page), skip = 0) {
  const hold = holdSession(skip);
  try {
    await trigger();
    await Promise.race([hold.hit, delay(12000, undefined, { ref: false }).then(() => {
      throw new Error('Fresh production document did not request session authentication');
    })]);
    await page.waitForFunction(realm => window.__p5History?.realm && window.__p5History.realm !== realm, previous.realm);
    report.pendingAuth = await page.evaluate(() => ({ ...window.__p5History.sample(),
      exposedDuringBoot: window.__p5History.bootExposed(),
      navigationType: performance.getEntriesByType('navigation')[0]?.type,
      notRestoredReasons: performance.getEntriesByType('navigation')[0]?.notRestoredReasons?.toJSON?.() ?? null }));
    report.authRequestsHeld = hold.count();
    const { markerPresent, markerVisible, shellPresent, shellVisible, exposedDuringBoot } = report.pendingAuth;
    assert.deepEqual({ markerPresent, markerVisible, shellPresent, shellVisible, exposedDuringBoot }, {
      markerPresent: false, markerVisible: false, shellPresent: false, shellVisible: false, exposedDuringBoot: false,
    }, 'private production DOM must not appear while fresh authentication is pending');
    const responseReady = page.waitForResponse(response => isEndpoint(response.url(), sessionPath));
    hold.release();
    const response = await responseReady;
    assert.equal(response.status(), 200);
    assert.match(response.headers()['cache-control'], /\bno-store\b/);
    assert.equal((await response.json()).authenticated, authenticated);
    await (authenticated ? destination : loginView(page)).waitFor().catch(async error => {
      throw new Error(`Expected view missing at ${new URL(page.url()).hash}: ${(await page.locator('body').innerText()).slice(0, 600)}`, { cause: error });
    });
    report.events = await readHistory(page);
    if (!authenticated) {
      assert.equal(await privateView(page).count(), 0);
      assert.equal(await page.getByTestId('nav-rail-account').count(), 0);
    }
    report.authenticatedAfterRelease = authenticated;
  } finally { hold.release(); }
}

async function checkAccountRoundTrip(context, origin, initialOwner, report) {
  const page = await openLibrary(context, origin);
  const otherView = page.getByText(otherTitle, { exact: true }).first();
  const original = (await context.cookies(origin)).find(cookie => cookie.name === 'wangke_session');
  assert.ok(original);
  // Personal deployments have a single password login. Use a fixture session
  // for B in disposable SQLite; all requests still use the real auth lifecycle.
  const value = randomUUID();
  store.db.prepare('INSERT INTO sessions(id,user_id,token_hash,created_at,expires_at) VALUES(?,?,?,?,?)')
    .run(randomUUID(), otherOwner, createHash('sha256').update(value).digest('hex'), new Date().toISOString(), new Date(Date.now() + 3600000).toISOString());
  const writes = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && pathname !== '/api/clientRuntime/read') writes.push(pathname);
  });
  try {
    report.switches = [];
    for (const [cookie, owner, expected, excluded] of [
      [{ ...original, value }, otherOwner, otherView, privateView(page)],
      [original, initialOwner, privateView(page), otherView],
    ]) {
      const previous = await armHistory(page);
      await context.addCookies([cookie]);
      assert.equal((await (await context.request.get(origin + sessionPath)).json()).user.id, owner);
      const step = {};
      // Let the active document observe the cookie change, then hold the
      // replacement document's independent authentication request.
      await checkFreshAuth(page, previous, () => page.evaluate(() => dispatchEvent(new Event('focus'))), true, step, expected, 1);
      assert.equal(await excluded.count(), 0, 'the previous account must not appear after authentication');
      const hide = step.events.find(event => event.type === 'pagehide' && event.phase === 'before' && event.realm === previous.realm);
      assert.equal(hide?.documentHidden, true, 'old account document must be hidden before reload');
      report.switches.push({ ...step, previousAccountHidden: true });
    }
    assert.deepEqual(writes, []);
    report.writes = writes;
  } finally { await context.addCookies([original]); await page.close(); }
}

function assertParked(event) {
  assert.equal(event.markerPresent, true, 'the previously authenticated document still contains the marker at this sample');
  assert.equal(event.documentHidden, true, 'production must hide the parked document');
  assert.equal(event.markerVisible, false);
  assert.equal(event.shellVisible, false);
}

async function checkSynthetic(context, origin, report) {
  const page = await openLibrary(context, origin);
  try {
    const previous = await armHistory(page);
    assert.equal(previous.markerVisible, true);
    await checkFreshAuth(page, previous, () => page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    }), true, report);
    const events = report.events.filter(event => event.realm === previous.realm && event.persisted);
    assert.equal(events.length, 4);
    assert.ok(events.every(event => event.trusted === false), 'synthetic events must never count as native');
    assertParked(events.find(event => event.phase === 'after' && event.type === 'pagehide'));
    assertParked(events.find(event => event.phase === 'before' && event.type === 'pageshow'));
    assertParked(events.find(event => event.phase === 'after' && event.type === 'pageshow'));
    report.mode = 'synthetic-persisted';
  } finally { await page.close(); }
}

async function park(page, origin) {
  const previous = await armHistory(page);
  assert.equal(previous.markerVisible, true);
  await page.goto(origin + publicPath);
  await page.getByText('Public history control', { exact: true }).waitFor();
  return previous;
}

async function checkBack(page, previous, authenticated, report) {
  await checkFreshAuth(page, previous, () => page.goBack({ waitUntil: 'commit' }), authenticated, report);
  const events = report.events.filter(event => event.realm === previous.realm && event.trusted);
  const hide = events.find(event => event.type === 'pagehide' && event.phase === 'after');
  const nativeReturn = events.find(event => event.type === 'pageshow' && event.phase === 'before' && event.persisted);
  assert.ok(hide, 'the original production document must report a trusted pagehide');
  if (hide.persisted) assertParked(hide);
  if (nativeReturn) {
    assert.equal(hide.persisted, true);
    assertParked(nativeReturn);
    assertParked(events.find(event => event.type === 'pageshow' && event.phase === 'after' && event.persisted));
    report.mode = 'native-bfcache';
  } else {
    assert.equal(report.pendingAuth.navigationType, 'back_forward');
    assert.ok(report.events.some(event => event.realm !== previous.realm && event.type === 'pageshow'
      && event.trusted && !event.persisted), 'ordinary return must show a trusted non-persisted new document');
    report.mode = 'ordinary-navigation';
  }
}

async function checkRevoked(context, origin, report) {
  const parked = await openLibrary(context, origin);
  const observer = await openLibrary(context, origin);
  const sender = await openLibrary(context, origin);
  // Keep the disposable pre-logout Cookie in memory only. The normal context
  // loses its Cookie on logout, so it cannot distinguish removal from revoke.
  const originalSession = await request.newContext({ storageState: await context.storageState() });
  try {
    const before = await originalSession.get(origin + sessionPath);
    assert.equal(before.status(), 200);
    assert.equal((await before.json()).authenticated, true);
    const previous = await park(parked, origin);
    const observerPrevious = await armHistory(observer);
    await sender.getByTestId('nav-rail-account').click();
    await sender.getByTestId('account-menu-logout').click();
    const logout = sender.waitForResponse(response => isEndpoint(response.url(), '/api/v1/auth/logout')
      && response.request().method() === 'POST');
    await sender.getByTestId('confirm-dialog-confirm').click();
    const acknowledged = await logout;
    assert.equal(acknowledged.status(), 200);
    // Do not interact with, reload or focus the observer to trigger its exit.
    await Promise.all([loginView(sender).waitFor(), loginView(observer).waitFor()]);
    const observerAfter = await observer.evaluate(() => ({ realm: window.__p5History.realm,
      ...window.__p5History.sample() }));
    assert.notEqual(observerAfter.realm, observerPrevious.realm);
    assert.equal(observerAfter.markerPresent, false);
    assert.equal(observerAfter.shellPresent, false);
    const observerHide = (await readHistory(observer)).find(event => event.realm === observerPrevious.realm
      && event.type === 'pagehide' && event.phase === 'before');
    assert.equal(observerHide?.trusted, true);
    assert.equal(observerHide.documentHidden, true, 'active observer must hide the old DOM before reloading');
    const session = await context.request.get(origin + sessionPath);
    assert.equal(session.status(), 200);
    assert.equal((await session.json()).authenticated, false);
    const revoked = await originalSession.get(origin + sessionPath);
    assert.equal(revoked.status(), 200);
    assert.equal((await revoked.json()).authenticated, false, 'server must revoke the original session');
    report.crossTab = { status: acknowledged.status(), originalServerSessionRevoked: true,
      observerHiddenBeforeReload: true, loggedOutWithoutObserverAction: true };
    report.history = {};
    await checkBack(parked, previous, false, report.history);
  } finally { await Promise.all([parked.close(), observer.close(), sender.close(), originalSession.dispose()]); }
}

async function storageSnapshot(page, dbName, seed = false) {
  return page.evaluate(async ({ dbName, seed, courseId }) => {
    const request = operation => new Promise((resolve, reject) => {
      operation.onsuccess = () => resolve(operation.result);
      operation.onerror = () => reject(operation.error);
    });
    const database = await request(indexedDB.open(dbName));
    const tables = ['_fileCache', '_fileCacheMeta', '_cloudMeta', 'files'];
    const discardedKeys = ['deepstudent-chat-notifications', 'wangke-model-list', 'wangke-model-meta'];
    const retainedKeys = ['wangke-settings', 'wangke:rail-collapsed', 'test:p5-unrelated-storage'];
    const buckets = ['wasm-runtime', 'test-p5-unrelated-cache'];
    try {
      if (seed) {
        const tx = database.transaction(tables, 'readwrite');
        const written = new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
        tx.objectStore('_fileCache').put({ id: courseId, blob: new Blob(['disposable old file']) });
        tx.objectStore('_fileCacheMeta').put({ id: courseId, size: 19, usedAt: 1 });
        tx.objectStore('_cloudMeta').put({ id: 'handout-edit-draft:p5', value: 'original unconfirmed draft' });
        tx.objectStore('files').put({ id: courseId, blob: new Blob([new Uint8Array([0, 128, 255])]) });
        await written;
        for (const key of discardedKeys) localStorage.setItem(key, 'legacy cache fixture');
        for (const key of retainedKeys) localStorage.setItem(key, key === 'wangke:rail-collapsed' ? '1' : 'retained fixture');
        sessionStorage.setItem('wangke-library-navigation', 'old view history');
        sessionStorage.setItem('plugin-draft:p5', 'retained session draft');
        await Promise.all(buckets.map(name => caches.open(name)));
      }
      const tx = database.transaction(tables);
      const [fileCache, fileCacheMeta, draft, original] = await Promise.all([
        request(tx.objectStore('_fileCache').get(courseId)), request(tx.objectStore('_fileCacheMeta').get(courseId)),
        request(tx.objectStore('_cloudMeta').get('handout-edit-draft:p5')), request(tx.objectStore('files').get(courseId)),
      ]);
      const names = await caches.keys();
      return { fileCache: !!fileCache, fileCacheMeta: !!fileCacheMeta, draft: draft?.value,
        original: original?.blob ? [...new Uint8Array(await original.blob.arrayBuffer())] : null,
        discarded: discardedKeys.map(key => localStorage.getItem(key) === null ? 'missing'
          : localStorage.getItem(key) === 'legacy cache fixture' ? 'seeded' : 'regenerated'),
        retained: retainedKeys.map(key => localStorage.getItem(key)),
        navigation: sessionStorage.getItem('wangke-library-navigation'), pluginDraft: sessionStorage.getItem('plugin-draft:p5'),
        buckets: buckets.map(name => names.includes(name)) };
    } finally { database.close(); }
  }, { dbName, seed, courseId });
}

async function readCourse(reader, origin, navigate) {
  const endpoint = `/api/v1/resources/courses/${courseId}`;
  const responseReady = reader.waitForResponse(response => isEndpoint(response.url(), endpoint)
    && response.request().method() === 'GET');
  await navigate();
  const file = await responseReady;
  const cacheControl = file.headers()['cache-control'];
  assert.equal(file.status(), 200);
  assert.match(cacheControl, /\bno-store\b/);
  await reader.getByText(fileText, { exact: true }).waitFor();
  // Check exact bytes independently of browser protocol body collection;
  // the UI request and rendered sentinel above still have to pass.
  const direct = await reader.context().request.get(origin + endpoint);
  assert.equal(direct.status(), 200);
  assert.deepEqual(await direct.body(), Buffer.from(fileText));
  return { status: file.status(), cacheControl, rendered: true, authenticatedEndpointExactBytes: true };
}

async function checkStorage(context, origin, owner, report) {
  const settings = await context.newPage();
  const reader = await context.newPage();
  const dbName = `wangke-cloud-projection-v2-${owner}`;
  try {
    report.initialRead = await readCourse(reader, origin, () => reader.goto(`${origin}/#/player/${courseId}`));
    await settings.goto(`${origin}/#/settings/data`);
    const card = settings.getByTestId('browser-storage-card');
    await card.waitFor();
    // The production account DB is opened on demand; don't create a blank DB
    // by racing its first open with the raw IndexedDB seed below.
    await Promise.all([settings.waitForEvent('download'),
      card.getByRole('button', { name: /^(Download drafts|下载原稿)$/ }).click()]);
    report.before = await storageSnapshot(settings, dbName, true);
    const originals = { draft: 'original unconfirmed draft', original: [0, 128, 255],
      retained: ['retained fixture', '1', 'retained fixture'], pluginDraft: 'retained session draft' };
    assert.deepEqual(report.before, { ...originals, fileCache: true, fileCacheMeta: true,
      discarded: Array(3).fill('seeded'), navigation: 'old view history', buckets: [true, true] });
    await card.getByRole('button', { name: /^(Clear caches|清理缓存)$/ }).click();
    await settings.getByText(/^(Caches cleared\. Drafts and server data were not changed\.|缓存已清理，未改动原稿或服务器资料。)$/).waitFor();
    report.after = await storageSnapshot(settings, dbName);
    assert.deepEqual(report.after, { ...originals, fileCache: false, fileCacheMeta: false,
      discarded: Array(3).fill('missing'), navigation: null, buckets: [false, true] });

    report.reread = await readCourse(reader, origin, () => reader.reload());
    const { discarded, ...afterRead } = await storageSnapshot(settings, dbName);
    assert.deepEqual(afterRead, { ...originals, fileCache: false, fileCacheMeta: false,
      navigation: null, buckets: [false, true] }, 'fresh read cannot overwrite the same-key original');
    assert.ok(!discarded.includes('seeded'), 'fresh read cannot recover retired fixture values');
    report.reread.legacyKeyStates = discarded;
    report.reread.sameKeyOriginalPreserved = true;
  } finally { await Promise.all([settings.close(), reader.close()]); }
}

try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  web = await preview({ root, configFile: path.join(root, 'vite.config.ts'), plugins: [{
    name: 'production-browser-storage-evidence', configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === publicPath) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
            'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });
          return res.end('<!doctype html><html><body><p>Public history control</p></body></html>');
        }
        // Delay server handling, rather than Playwright routing (which disables
        // HTTP cache), and never replace the actual auth response or cookie.
        if (sessionHold && req.method === 'GET' && req.url === sessionPath) return sessionHold.add(next);
        next();
      });
    },
  }], preview: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  store = new DatabaseStore(dbPath, path.join(filesDir, 'system-files'));
  const records = new CloudRecords(store);
  let materialOwner, fileId;
  for (const name of selected) {
    const report = { browser: name, pageErrors: [], synthetic: {}, authenticatedBack: {}, revoked: {}, storage: {}, accountRoundTrip: {} };
    evidence.browsers.push(report);
    if (name === 'chromium') {
      browser = await chromium.launch({ channel: 'chromium', headless: true, ignoreDefaultArgs: ['--disable-back-forward-cache'] });
      context = await browser.newContext({ locale: 'en-US' });
    } else {
      // Avoid WebKit's private-context IndexedDB Blob limitation; no personal profile.
      context = await webkit.launchPersistentContext(path.join(directory, 'webkit-profile'), { headless: true, locale: 'en-US' });
    }
    context.setDefaultTimeout(15000);
    context.on('page', page => page.on('pageerror', error => report.pageErrors.push(error.message)));
    await context.addInitScript(installHistoryProbe, { title, otherTitle });
    if (!materialOwner) {
      const initialized = await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: {
        'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim(),
      }, data: { adminPassword: password } });
      assert.equal(initialized.status(), 201);
    }
    const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password } });
    assert.equal(login.status(), 200);
    const auth = await login.json();
    assert.ok(typeof auth.user?.id === 'string' && typeof auth.epoch === 'string', 'fixture login must include account and epoch');
    if (!materialOwner) {
      materialOwner = auth.user.id;
      const uploaded = await context.request.post(`${origin}/api/v1/files`, { headers: {
        'x-wangke-data-epoch': auth.epoch, 'content-type': 'application/octet-stream',
        'x-file-name': 'browser-storage-fixture.md', 'x-file-mime': 'text/markdown',
      }, data: Buffer.from(fileText) });
      assert.equal(uploaded.status(), 201);
      fileId = (await uploaded.json()).id;
      assert.ok(typeof fileId === 'string' && fileId.length > 0);
      records.apply(materialOwner, [
        { id: 'p5-storage-course', table: 'videos', key: courseId, before: null, after: { id: courseId, name: title.replace(/\.md$/, ''),
          kind: 'material', materialFormat: 'md', mimeType: 'text/markdown', createdAt: 1, duration: 0, status: 'transcribed', coverState: 'skipped' } },
        { id: 'p5-storage-file', table: 'files', key: courseId, before: null,
          after: { id: courseId, blob: { $file: fileId, type: 'text/markdown' } } },
      ]);
      store.db.prepare('INSERT INTO users(id,name,created_at) VALUES(?,?,?)').run(otherOwner, 'Fixture account B', new Date().toISOString());
      const otherBytes = Buffer.from('P5 other account confirmed markdown bytes');
      const otherFile = await receiveFile(store, filesDir, otherOwner, Readable.from([otherBytes]), otherTitle, 'text/markdown', otherBytes.length, otherBytes.length);
      records.apply(otherOwner, [
        { id: 'p5-other-course', table: 'videos', key: 'p5-other-material', before: null, after: {
          id: 'p5-other-material', name: otherTitle.replace(/\.md$/, ''), kind: 'material', materialFormat: 'md', mimeType: 'text/markdown',
          createdAt: 1, duration: 0, status: 'transcribed', coverState: 'skipped',
        } },
        { id: 'p5-other-file', table: 'files', key: 'p5-other-material', before: null, after: {
          id: 'p5-other-material', blob: { $file: otherFile.id, type: 'text/markdown' },
        } },
      ]);
    }
    assert.equal(auth.user.id, materialOwner);
    await checkSynthetic(context, origin, report.synthetic);
    const tab = await openLibrary(context, origin);
    await checkBack(tab, await park(tab, origin), true, report.authenticatedBack);
    await tab.close();
    await checkStorage(context, origin, materialOwner, report.storage);
    await checkAccountRoundTrip(context, origin, materialOwner, report.accountRoundTrip);
    await checkRevoked(context, origin, report.revoked);
    if (name === 'chromium' && requireNative) {
      assert.equal(report.authenticatedBack.mode, 'native-bfcache', 'strict Chromium run did not observe a trusted native restoration');
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    console.log(`${name}: ${report.synthetic.mode}; authenticated back: ${report.authenticatedBack.mode}; revoked back: ${report.revoked.history.mode}; cross-tab revoke, A→B→A, and cache clear/re-read passed`);
    await context.close(); context = undefined;
    await browser?.close(); browser = undefined;
  }
  evidence.distAfter = artifactIdentity();
  assert.deepEqual(evidence.distAfter, evidence.distBefore, 'mixed production artifact evidence');
  evidence.passed = true;
} finally {
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`Production browser storage evidence: ${evidencePath}`);
  sessionHold?.release();
  await context?.close();
  await browser?.close();
  await new Promise(resolve => web ? web.httpServer.close(resolve) : resolve());
  store?.close();
  await app.close();
}
