/** Course composer + exit review with real auth, private draft routes and SQLite. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { createServer } from 'vite';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-drafts-'));
const dbPath = path.join(directory, 'db.sqlite');
Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret'), CLOUD_WORKER_DISABLED: '1' });
const { buildServer } = await import('../apps/api/src/server.ts');
const { CloudRecords } = await import('../apps/api/src/cloud/records.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const app = buildServer({ dbPath, fetch: async () => { throw new Error('unexpected_external_fetch'); } });
const fixture = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import CourseChat from '/src/pages/CourseChat.tsx';
import {FeedbackHost} from '/src/ui/feedback.tsx';
import {startCloud} from '/src/cloud/sync.ts';
import {logoutCloud} from '/src/cloud/logout.ts';
import {useCourseChat} from '/src/store/courseChat.ts';
import {useEditorDraft} from '/src/client/useEditorDraft.ts';
import {usePageOriginals} from '/src/client/usePageOriginals.ts';
import i18n from '/src/i18n';
import '/src/theme.css';
const session=await (await fetch('/api/v1/auth/session')).json();
await startCloud(session.user.id, {epoch:session.epoch});
await i18n.changeLanguage('en-US');
await useCourseChat.getState().bootstrap();
await useCourseChat.getState().loadSession(41001);
function OtherOriginal(){
 const other=useEditorDraft('course-chat','41002'), text='unselected second draft';
 usePageOriginals(()=>location.search && other.canSaveOnExit ? [{kind:'assistant',key:'41002',input:{text},save:()=>other.write({text},'exit-save')}] : []);
 return React.createElement('span', {'data-testid':'second-ready', 'data-ready':other.canSaveOnExit ? 'yes':'no'});
}
createRoot(document.getElementById('root')).render(React.createElement(MemoryRouter,null,React.createElement(FeedbackHost),React.createElement(OtherOriginal),React.createElement(CourseChat)));
window.probe={review:logoutCloud, draft:()=>useCourseChat.getState().draft};`;

let web, browser, store;
try {
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  web = await createServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), cacheDir: path.join(directory, 'vite-cache'), plugins: [{
    name: 'editor-draft-fixture', resolveId: id => id === '/__draft-entry.js' ? '\0editor-drafts' : undefined,
    load: id => id === '\0editor-drafts' ? fixture : undefined,
    configureServer(server) { server.middlewares.use((req, res, next) => {
      if (req.url.split('?')[0] !== '/__drafts') return next();
      res.setHeader('content-type', 'text/html'); res.end('<div id="root"></div><script type="module" src="/__draft-entry.js"></script>');
    }); },
  }], server: { host: '127.0.0.1', watch: null, hmr: false, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } } });
  await web.listen(); const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await (process.env.BROWSER === 'webkit' ? webkit : chromium).launch();
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const password = 'editor-draft-fixture-password';
  assert.equal((await context.request.post(origin + '/api/v1/bootstrap/initialize', { headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, data: { adminPassword: password } })).ok(), true);
  const auth = await context.request.post(origin + '/api/v1/auth/password/login', { data: { password } });
  const { user: { id: owner }, epoch } = await auth.json();
  store = new DatabaseStore(dbPath, path.join(directory, 'files/system-files'));
  const records = new CloudRecords(store);
  for (const id of [41001, 41002]) records.apply(owner, [{ id: crypto.randomUUID(), table: 'chatSessions', key: id, before: null,
    after: { id, videoId: '__library_assistant__', title: `Draft conversation ${id}`, createdAt: id } }]);
  const drafts = '/api/v1/editor-drafts/course-chat/';
  const count = table => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  const page = await context.newPage();
  const writes = [];
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/') && url.pathname !== '/api/clientRuntime/read' && !['GET', 'HEAD'].includes(request.method())) writes.push([request.method(), url.pathname]); });
  await page.goto(origin + '/__drafts?other=1');
  await expect(page.getByTestId('second-ready')).toHaveAttribute('data-ready', 'yes', { timeout: 60_000 });
  const input = page.locator('.course-chat__composer .cm-content');
  const text = '  Private pending course question  ';
  await input.fill(text);
  await expect.poll(() => page.evaluate(() => probe.draft())).toBe(text);
  await expect(page.getByTestId('editor-draft-save')).toBeEnabled();
  const tasksBefore = count('cloud_tasks'), commandsBefore = count('client_commands');
  const review = page.evaluate(() => { window.review = probe.review(); });
  const dialog = page.getByTestId('confirm-dialog-danger');
  await expect(dialog.getByTestId('logout-save-page')).toHaveCount(2);
  assert.deepEqual(writes, [], 'opening review is read-only');
  await dialog.getByTestId('logout-save-page').filter({ hasText: '41001' }).click();
  await expect(dialog.getByRole('status')).toBeVisible();
  await expect(dialog.getByTestId('logout-save-page')).toHaveCount(1);
  assert.deepEqual(writes, [['PUT', drafts + '41001']]);
  assert.equal(count('editor_drafts'), 1);
  assert.equal(count('client_commands'), commandsBefore + 1);
  assert.equal(count('cloud_tasks'), tasksBefore);
  const latest = await context.request.get(origin + drafts + '41001');
  assert.equal(latest.headers()['cache-control'], 'private, no-store');
  const saved = await latest.json();
  assert.deepEqual(saved.content, { text });
  assert.deepEqual(await (await context.request.get(origin + drafts + '41002')).json(), { revision: null, content: null });
  await dialog.getByTestId('confirm-dialog-cancel').click();
  await review;
  await page.evaluate(() => window.review);
  await page.reload();
  await expect(page.getByTestId('editor-draft-restore')).toBeEnabled();
  assert.equal(await page.evaluate(() => probe.draft()), '');
  await input.fill('Do not replace this');
  await expect(page.getByTestId('editor-draft-restore')).toBeDisabled();
  await input.fill('');
  await page.getByTestId('editor-draft-restore').click();
  await expect.poll(() => page.evaluate(() => probe.draft())).toBe(text);
  assert.deepEqual(writes, [['PUT', drafts + '41001']], 'reload and restore are read-only');
  const write = (headers, data) => context.request.put(origin + drafts + '41001', { headers, data });
  const payload = { operationId: crypto.randomUUID(), expected: saved.revision, content: { text: 'Explicit second revision' } };
  assert.equal((await write({}, payload)).status(), 409);
  assert.equal((await write({ 'x-wangke-data-epoch': crypto.randomUUID() }, payload)).status(), 409);
  assert.equal((await write({ 'x-wangke-data-epoch': epoch }, { ...payload, expected: null })).status(), 409);
  assert.equal(count('client_commands'), commandsBefore + 1);
  const headers = { 'x-wangke-data-epoch': epoch };
  assert.deepEqual(await (await write(headers, payload)).json(), { revision: payload.operationId, content: payload.content });
  assert.deepEqual(await (await write(headers, payload)).json(), { revision: payload.operationId, content: payload.content });
  assert.equal(count('client_commands'), commandsBefore + 2);
  assert.equal(count('cloud_tasks'), tasksBefore);
  const lost = await context.newPage();
  const lostWrites = [], queries = [];
  const privateUrl = origin + drafts + '41001';
  lost.on('request', request => { if (request.url().startsWith(privateUrl)) (request.method() === 'GET' ? queries : lostWrites).push(request.url()); });
  // Drop only the acknowledgement, after a real SQLite commit.
  await lost.route(privateUrl, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    assert.equal((await route.fetch()).status(), 200);
    await route.abort('failed');
  });
  await lost.goto(origin + '/__drafts');
  await expect(lost.getByTestId('editor-draft-remove')).toBeEnabled({ timeout: 60_000 });
  await lost.getByTestId('editor-draft-remove').click();
  await lost.getByTestId('confirm-dialog-confirm').click();
  const check = lost.getByTestId('editor-draft-check');
  await expect(check).toBeEnabled();
  await check.click();
  await expect(check).toHaveCount(0);
  assert.equal(lostWrites.length, 1);
  assert.equal(queries.filter(url => url.includes('/receipts/')).length, 1);
  assert.equal(count('client_commands'), commandsBefore + 3);
  assert.equal((await (await context.request.get(privateUrl)).json()).content, null);
  const orphan = { operationId: crypto.randomUUID(), expected: null, content: { text: '  Preserve deleted conversation draft  ' } };
  assert.equal((await context.request.put(origin + drafts + '41002', { headers, data: orphan })).status(), 200);
  records.apply(owner, [{ id: crypto.randomUUID(), table: 'chatSessions', key: 41002, before: records.get(owner, 'chatSessions', 41002), after: null }]);
  assert.equal((await context.request.get(origin + drafts + '41002')).status(), 404);
  const archiveUrl = origin + '/api/v1/editor-drafts/export';
  const archive = await context.request.get(archiveUrl);
  assert.equal(archive.headers()['cache-control'], 'private, no-store');
  assert.deepEqual(await archive.json(), { format: 'wangke-editor-drafts-v1', originals: [{ kind: 'course-chat', target: '41002', revision: orphan.operationId, content: orphan.content }] });
  assert.equal((await (await browser.newContext()).request.get(archiveUrl)).status(), 401);
  console.log(`PASS ${process.env.BROWSER ?? 'chromium'} course draft: selected-only exit save, no business writes, explicit reload restore, CAS and generation fence, stable retry receipt`);
} finally { await browser?.close(); await web?.close(); store?.close(); await app.close(); }
