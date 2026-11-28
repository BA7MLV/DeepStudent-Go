import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { fixtureDomain, fixturePreference } from './fixture-domain.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wangke-empty-states-'));
const shots = process.env.SCREENSHOT_DIR ?? path.join(os.tmpdir(), 'opencode', 'wangke-empty-states');
Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret'), CLOUD_WORKER_DISABLED: '1' });
const { buildServer } = await import('../apps/api/src/server.ts');
const api = buildServer({ dbPath: path.join(directory, 'db.sqlite') });
const errors = [];
let vite, browser, page;

try {
  process.env.WANGKE_API_PROXY = await api.listen({ host: '127.0.0.1', port: 0 });
  const secret = fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim();
  const password = 'empty-states-fixture';
  const initialized = await api.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': secret }, payload: { adminPassword: password } });
  assert.equal(initialized.statusCode, 201);
  const login = await api.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password } });
  const cookie = login.headers['set-cookie'].split(';')[0];
  const call = async (method, url, payload) => {
    const response = await api.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  };
  await fixturePreference(api, cookie, login.json(), 'uiLanguage', 'zh-CN');
  vite = await createServer({ root: new URL('../apps/web', import.meta.url).pathname, cacheDir: path.join(directory, 'vite-cache'), server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'light', serviceWorkers: 'block', viewport: { width: 1280, height: 820 } });
  const [name, value] = cookie.split(/=(.*)/s);
  await context.addCookies([{ url: origin, name, value }]);
  await context.route('https://models.dev/**', route => route.fulfill({ json: {} }));
  let heldDirectory;
  await context.routeWebSocket('**/api/remote.mux', socket => {
    const server = socket.connectToServer();
    socket.onMessage(message => {
      const wire = String(message);
      if (wire.includes('clientRuntime/watch') && wire.includes('复习资料') && !heldDirectory) {
        heldDirectory = () => server.send(message);
      } else server.send(message);
    });
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  fs.mkdirSync(shots, { recursive: true });
  const shot = async file => {
    await page.locator('.resource-canvas-reveal.is-revealing').waitFor({ state: 'hidden' });
    await page.getByText('已上传 1 个文件', { exact: true }).waitFor({ state: 'hidden' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(shots, `${file}.png`), animations: 'disabled' });
  };
  const list = page.getByTestId('resource-list');
  const empty = page.getByTestId('resource-empty');
  const noResult = page.getByTestId('resource-no-results');
  const failure = page.getByTestId('resource-read-failed');
  const search = page.locator('.finder-search input');
  const focused = target => target.evaluate(el => el === document.activeElement);

  await page.goto(`${origin}/#/library`);
  await empty.getByRole('heading', { name: '还没有资源' }).waitFor({ timeout: 60000 });
  await shot('01-resources-home');
  await empty.getByRole('button', { name: '新建文件夹' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input').fill('期末复习');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const folderTile = list.getByTestId('resource-entry').filter({ hasText: '期末复习' }).locator('.resource-open');
  await folderTile.click();
  await empty.getByRole('heading', { name: '这个文件夹还是空的' }).waitFor();
  await shot('02-empty-folder');

  const chooser = page.waitForEvent('filechooser');
  await empty.getByRole('button', { name: '上传文件' }).click();
  await (await chooser).setFiles({ name: '复习提纲.txt', mimeType: 'text/plain', buffer: Buffer.from('example') });
  const file = list.getByTestId('resource-entry').filter({ hasText: '复习提纲.txt' });
  await file.waitFor();
  assert.equal(await empty.count(), 0);
  await search.fill('往年试题');
  await noResult.getByRole('heading', { name: '没有与“往年试题”匹配的文件或文件夹' }).waitFor();
  assert.equal(await noResult.locator('svg').count(), 0);
  await shot('03-no-results');
  await noResult.getByRole('button', { name: '清除搜索' }).click();
  assert.equal(await focused(search), true);
  assert.equal(await search.inputValue(), '');
  await file.waitFor();

  // A read failure must not discard the last visible list or overwrite the active search.
  await context.setOffline(true);
  await page.getByTestId('resource-stale-notice').waitFor();
  await file.waitFor();
  assert.equal(await failure.count(), 0);
  await context.setOffline(false);
  await page.getByTestId('resource-stale-notice').waitFor({ state: 'hidden' });

  const folder = (await call('GET', '/resources')).entries.find(entry => entry.name === '期末复习');
  const missingPath = new URLSearchParams({ folder: folder.projectId, path: '复习资料' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(hash => { location.hash = hash; }, `/library?${missingPath}`);
  const skeleton = list.getByTestId('resource-skeleton');
  await skeleton.waitFor();
  assert.equal(await list.getAttribute('aria-busy'), 'true');
  assert.equal(await skeleton.locator('.skel-breathe').first().evaluate(el => getComputedStyle(el).animationName), 'none');
  assert.equal(await empty.count() + await noResult.count() + await failure.count(), 0);
  assert.equal(typeof heldDirectory, 'function');
  heldDirectory();
  await failure.getByRole('heading', { name: '无法加载这个文件夹' }).waitFor();
  assert.notEqual(await list.getAttribute('aria-busy'), 'true');
  assert.doesNotMatch(await failure.innerText(), /ENOENT|not_found/i);
  assert.equal(await empty.count(), 0);
  await shot('04-folder-read-failure');
  const created = await fixtureDomain(api, cookie, login.json(), 'resourceCommand', { operationId: crypto.randomUUID(), operation: { kind: 'createDirectory', projectId: folder.projectId, path: '复习资料' } });
  assert.equal(created.ok, true);
  await call('PUT', `/projects/${folder.projectId}/text?path=${encodeURIComponent('复习资料/提纲.txt')}`, { text: 'Ready', expectedRevision: null });
  await failure.getByRole('button', { name: '重试' }).click();
  await list.getByText('提纲.txt', { exact: true }).waitFor();
  assert.equal(await failure.count(), 0);
  assert.equal(await focused(search), true);

  const archived = await call('POST', '/resources/folders', { name: '已归档' });
  await call('PATCH', `/projects/${archived.id}`, { archived: true });
  await page.evaluate(id => { location.hash = `/library?folder=${id}`; }, archived.id);
  await empty.getByText('有新文件添加到这个文件夹时，它们会显示在这里。', { exact: true }).waitFor();
  assert.equal(await empty.getByRole('button').count(), 0);

  await page.getByTestId('nav-rail-chat').click();
  await page.getByTestId('chat-go-import').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.locator('html.dark').waitFor();
  let failProjectRead = true;
  let projectReads = 0;
  await page.route('**/api/clientRuntime/read', async route => {
    if (!failProjectRead || route.request().postDataJSON()?.payload?.args?.request?.kind !== 'resources') return route.continue();
    projectReads++;
    await route.abort('failed');
  });
  await page.getByTestId('chat-go-import').click();
  const picker = page.getByTestId('chat-project-picker');
  const pickerFailure = picker.getByTestId('chat-project-list-failed');
  await pickerFailure.getByRole('heading', { name: '无法加载项目' }).waitFor();
  assert.ok(projectReads > 0);
  assert.doesNotMatch(await picker.innerText(), /还没有项目|没有匹配的项目/);
  assert.equal(await picker.getByRole('status').textContent(), '无法加载项目');
  const pickerSearch = picker.getByRole('textbox', { name: '搜索项目' });
  await pickerSearch.fill('期末');
  await picker.getByRole('textbox', { name: '项目名称', exact: true }).fill('新项目');
  await shot('05-project-picker-dark-mobile');
  failProjectRead = false;
  await pickerFailure.getByRole('button', { name: '重试' }).click();
  await picker.getByRole('button', { name: '期末复习', exact: true }).waitFor();
  assert.equal(await focused(pickerSearch), true);
  assert.equal(await pickerSearch.inputValue(), '期末');
  assert.equal(await picker.getByRole('textbox', { name: '项目名称', exact: true }).inputValue(), '新项目');

  await fixturePreference(api, cookie, login.json(), 'uiLanguage', 'en-US', 'zh-CN');
  await page.goto(`${origin}/#/library?folder=${folder.projectId}`);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.locator('html[lang="en-US"]').waitFor();
  const longQuery = 'Long-course-video-filename-with-no-breaks-'.repeat(4);
  await search.fill(longQuery);
  await noResult.getByRole('heading', { name: `No files or folders match “${longQuery}”` }).waitFor();
  assert.equal(await list.evaluate(el => el.scrollWidth <= el.clientWidth), true, 'the long search title wraps within the canvas');
  const clear = await noResult.getByRole('button', { name: 'Clear search' }).boundingBox();
  assert.ok(clear && clear.y >= 0 && clear.y + clear.height <= 780, 'clear search is visible on a narrow screen');

  assert.deepEqual(errors, []);
  console.log(`PASS: Resources & project-picker empty states. Screenshots: ${shots}`);
} catch (error) {
  if (page) {
    console.error(await page.locator('body').ariaSnapshot());
    await page.screenshot({ path: path.join(shots, 'test-failure.png') });
  }
  throw error;
} finally {
  await browser?.close(); await vite?.close(); await api.close(); fs.rmSync(directory, { recursive: true, force: true });
}
