import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import { apiRoot, chunkBytes, createAccount, fixtureBytes, openApi, tempUploadDir } from './lib/file-upload-fixture.mjs';

const directory = tempUploadDir();
let api = await openApi(directory);
const port = Number(new URL(api.origin).port);
const db = new Database(api.dbPath);
const epoch = randomUUID();
const accounts = [createAccount(db, 'Browser A', epoch), createAccount(db, 'Browser B')];
db.prepare("INSERT INTO app_state (key,value) VALUES ('initialized','true')").run();
let web;
let dropResponse;
const evidence = [];

try {
  web = await createServer({ root: path.resolve('apps/web'), envFile: false, cacheDir: path.join(directory, 'vite-cache'),
    plugins: [{ name: 'upload-fixture', configureServer(server) {
      server.middlewares.use(async (request, reply, next) => {
        if (request.url === '/__upload-fixture') {
          const html = await server.transformIndexHtml(request.url, '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/__upload-fixture.jsx"></script></body></html>');
          reply.writeHead(200, { 'content-type': 'text/html' }).end(html);
        } else next();
      });
    }, resolveId(id) { if (id === '/__upload-fixture.jsx') return id; }, load(id) {
      if (id !== '/__upload-fixture.jsx') return;
      return `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { applyLocale } from '/src/i18n/index.ts';
        import { FileUploadSessions } from '/src/cloud/FileUploadSessions.tsx';
        import { serverClient } from '/src/api/serverClient.ts';
        import { accountLifetime, invalidateAccountLifetime } from '/src/client/account-lifecycle.ts';
        import { pinDataGeneration } from '/src/client/data-generation.ts';
        import { beginExitReview } from '/src/client/exit-review.ts';
        await applyLocale('en-US');
        const session = await serverClient.session();
        if (session.authenticated && session.epoch) {
          const lifetime = accountLifetime(session.user.id);
          pinDataGeneration(lifetime, session.epoch);
          window.probeExit = () => { window.endExit = beginExitReview(lifetime); };
          window.probeInvalidate = invalidateAccountLifetime;
          createRoot(document.getElementById('root')).render(<FileUploadSessions />);
        }
      `;
    } }], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false, proxy: { '/api': {
      target: api.origin, changeOrigin: false, selfHandleResponse: true,
      configure(proxy) {
        proxy.on('proxyRes', (response, request, downstream) => {
          if (!dropResponse?.matches(request)) {
            downstream.writeHead(response.statusCode, response.headers);
            response.pipe(downstream);
            return;
          }
          const drop = dropResponse;
          dropResponse = undefined;
          // Let both browsers send their native request body intact. Lose only
          // the response after the real API has confirmed its write.
          response.resume();
          downstream.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
          downstream.write('{', () => {
            downstream.destroy();
            drop.observed(response.statusCode);
          });
        });
      },
    } } } });
  await web.listen();
  const origin = web.resolvedUrls.local[0].replace(/\/$/, '');
  const fixtureUrl = `${origin}/__upload-fixture`;
  const name = 'resume-cross-reload.bin';
  const original = { name, mimeType: 'application/octet-stream', buffer: fixtureBytes };
  const badBytes = Buffer.from(fixtureBytes);
  badBytes[fixtureBytes.length - 1] ^= 255;
  for (const [engine, driver] of Object.entries({ chromium, webkit })) {
    if (process.env.UPLOAD_BROWSER && process.env.UPLOAD_BROWSER !== engine) continue;
    const browser = await driver.launch();
    const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
    async function switchAccount(account) {
      await context.clearCookies();
      const [name, value] = account.cookie.split('=');
      await context.addCookies([{ name, value, url: origin }]);
    }
    try {
      await switchAccount(accounts[0]);
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const errors = [], browserLogs = [], writes = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') browserLogs.push(message.text()); });
      page.on('request', request => {
        const { pathname, searchParams } = new URL(request.url());
        if (pathname.startsWith(apiRoot) && !['GET', 'HEAD'].includes(request.method())) writes.push({ method: request.method(), pathname, offset: searchParams.get('offset') });
      });
      const open = () => page.getByRole('button', { name: 'Show uploads' }).click();
      const row = () => page.getByTestId('file-upload-row').filter({ hasText: name }).first();
      const offset = () => row().getByTestId('file-upload-progress').getAttribute('data-offset');
      const waitOffset = value => row().locator(`[data-offset="${value}"]`).waitFor();
      await page.goto(fixtureUrl);
      await open().catch(async error => { throw new Error(`${error.message}\n${[...errors, ...browserLogs].join('\n')}\n${await page.locator('body').innerText()}`); });
      await page.getByRole('button', { name: 'New upload' }).click();
      await page.getByTestId('file-upload-source').setInputFiles(original);

      // Commit the first chunk, lose the response for the second after SQLite
      // has confirmed it, and prove the UI does not retry or move its offset.
      const gate = new Promise(resolve => { dropResponse = {
        matches: request => request.method === 'PATCH' && request.url.startsWith(apiRoot) && new URL(request.url, origin).searchParams.get('offset') === String(chunkBytes),
        observed: resolve,
      }; });
      await page.getByRole('button', { name: 'Verify and upload' }).click();
      assert.equal(await Promise.race([gate, new Promise((_, reject) => { const id = setTimeout(() => reject(new Error(`No second chunk for ${engine}: ${errors.join(' ')}`)), 15000); id.unref(); })]), 200);
      await page.getByRole('alert').filter({ hasText: 'Could not confirm' }).waitFor();
      assert.equal(await offset(), String(chunkBytes));
      const sessionPath = writes.find(request => request.method === 'POST').pathname;
      const afterInterruption = writes.length;
      await api.stop('SIGKILL');
      api = await openApi(directory, port);
      await page.reload();
      await open();
      // Wait for this exact server session, not a completed row from the other engine.
      await waitOffset(2 * chunkBytes);
      await page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
      assert.equal(writes.length, afterInterruption, 'reload/reconnect must not dispatch');
      assert.equal(await page.getByTestId('file-upload-source').count(), 0, 'original file selection must not survive reload');

      await row().getByRole('button', { name: 'Select original file' }).click();
      await page.getByTestId('file-upload-source').setInputFiles({ ...original, buffer: badBytes });
      await page.getByRole('button', { name: 'Verify and resume' }).click();
      await page.getByRole('alert').filter({ hasText: 'does not match the original' }).waitFor();
      assert.equal(writes.length, afterInterruption, 'same name and size with one different byte must not dispatch');

      await page.evaluate(() => window.probeExit());
      await page.getByTestId('file-upload-source').setInputFiles(original);
      await page.getByRole('button', { name: 'Verify and resume' }).click();
      await page.getByRole('alert').filter({ hasText: 'Could not confirm' }).waitFor();
      assert.equal(writes.length, afterInterruption, 'exit review must not dispatch');
      await page.evaluate(() => window.endExit());
      await page.getByTestId('file-upload-source').setInputFiles(original);
      await page.getByRole('button', { name: 'Verify and resume' }).click();
      await waitOffset(fixtureBytes.length);
      assert.equal(writes.at(-1).offset, String(2 * chunkBytes));
      assert.equal(writes.length, afterInterruption + 1, 'only the missing final chunk should be transported');

      await switchAccount(accounts[1]);
      const other = await context.newPage();
      await other.goto(fixtureUrl);
      await other.getByRole('button', { name: 'Show uploads' }).click();
      await other.getByText('No recent uploads.').waitFor();
      assert.equal((await context.request.get(`${origin}${sessionPath}`)).status(), 404);
      await other.close();
      await switchAccount(accounts[0]);
      assert.equal(writes.length, afterInterruption + 1);

      const publishGate = new Promise(resolve => { dropResponse = {
        matches: request => request.method === 'POST' && new URL(request.url, origin).pathname === `${sessionPath}/finalize`,
        observed: resolve,
      }; });
      await row().getByRole('button', { name: 'Publish file' }).click();
      await page.getByRole('alert').filter({ hasText: 'Could not confirm' }).waitFor();
      assert.equal(await publishGate, 200);
      const published = await (await context.request.get(`${origin}${sessionPath}`)).json();
      assert.equal(published.status, 'completed');
      await page.getByRole('button', { name: 'Refresh upload status' }).click();
      const download = page.locator(`a[href$="/files/${published.fileId}"]`);
      await download.waitFor();
      const href = new URL(await download.getAttribute('href'), origin).href;
      const full = await context.request.get(href);
      assert.equal(full.status(), 200);
      assert.deepEqual(await full.body(), fixtureBytes);
      const range = await context.request.get(href, { headers: { range: 'bytes=-17' } });
      assert.equal(range.status(), 206);
      assert.deepEqual(await range.body(), fixtureBytes.subarray(-17));
      const screenshot = path.join(directory, `${engine}.png`);
      await page.screenshot({ path: screenshot });

      await page.evaluate(() => window.probeInvalidate());
      await page.getByRole('button', { name: 'Show uploads' }).waitFor();
      assert.equal(await download.count(), 0, 'invalidating an account releases its private view');
      assert.equal(writes.length, afterInterruption + 2);
      assert.deepEqual(errors, []);
      const settings = await context.newPage();
      await settings.goto(`${origin}/#/settings/data`);
      const tool = settings.getByTestId('file-upload-sessions');
      await tool.getByRole('button', { name: /查看上传|Show uploads/ }).click({ timeout: 30000 });
      await tool.locator(`a[href$="/files/${published.fileId}"]`).waitFor();
      const settingsScreenshot = path.join(directory, `${engine}-settings.png`);
      await settings.screenshot({ path: settingsScreenshot });
      await settings.close();
      evidence.push({ engine, version: browser.version(), offsetBeforeReload: chunkBytes, offsetAfterReload: 2 * chunkBytes, resumedAt: Number(writes.at(-2).offset), bytes: fixtureBytes.length, rangeBytes: 17, writes, screenshot, settingsScreenshot });
      console.log(`PASS ${engine}: upload UI on real HTTP/SQLite; lost chunk/finalize responses, process restart/reload, source re-verification, no automatic writes, account isolation, bytes/Range`);
    } finally { await context.close(); await browser.close(); }
  }
  assert.ok(evidence.length);
  fs.writeFileSync(path.join(directory, 'upload-evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${path.join(directory, 'upload-evidence.json')}`);
} finally { await web?.close(); db.close(); await api.stop(); }
