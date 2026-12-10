// Usage from repo root: npm run build && npx tsx scripts/shot-readme.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { preview } from 'vite';
import { fixtureBrowserDomain, seedFixtureRecords } from './fixture-domain.mjs';

const root = fileURLToPath(new URL('../apps/web/', import.meta.url));
const output = new URL('../docs/images/', import.meta.url);
const directory = await mkdtemp(path.join(os.tmpdir(), 'deepstudent-readme-'));
const secretFile = path.join(directory, 'bootstrap-secret');
const folderName = '线性代数';
const noteName = '特征值与特征向量.md';
const notes = [
  [noteName, String.raw`# 特征值与特征向量

## 从线性变换出发

大多数向量经过矩阵变换后会改变方向。特征向量则不偏离原来所在的直线，只会拉伸、压缩，或反向。

$$A\mathbf{v}=\lambda\mathbf{v}\qquad(\mathbf{v}\ne 0)$$

这里的 $\lambda$ 是特征值，$\mathbf{v}$ 是与它对应的特征向量。

## 例题：沿坐标轴拉伸

设 $A=\begin{pmatrix}3&0\\0&2\end{pmatrix}$。分别用 $A$ 乘两个坐标轴方向上的单位向量：

| 方向 | 变换结果 | 特征值 |
| --- | --- | --- |
| $x$ 轴 | $(1,0)\mapsto(3,0)$ | $3$ |
| $y$ 轴 | $(0,1)\mapsto(0,2)$ | $2$ |

## 自检

试算 $A(1,1)^\mathsf{T}$。为什么 $(1,1)^\mathsf{T}$ 不是特征向量？`],
  ['矩阵与线性变换.md', '# 矩阵与线性变换\n\n从平面上的旋转、缩放与投影理解矩阵乘法。'],
  ['对角化与相似矩阵.md', '# 对角化与相似矩阵\n\n用特征向量作为基底，把重复的矩阵乘法化为逐坐标计算。'],
  ['期末复习清单.md', '# 期末复习清单\n\n- [ ] 计算特征值与特征向量\n- [ ] 判定矩阵是否可对角化\n- [ ] 复习正交投影'],
];

let app, web, browser;
try {
  Object.assign(process.env, {
    NODE_ENV: 'test', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'),
    BOOTSTRAP_SECRET_FILE: secretFile, CLOUD_WORKER_DISABLED: '1',
  });
  const { buildServer } = await import('../apps/api/src/server.ts');
  app = buildServer({ dbPath: path.join(directory, 'db.sqlite'), fetch: async () => { throw new Error('README capture does not use external services'); } });
  const backend = await app.listen({ host: '127.0.0.1', port: 0 });
  web = await preview({ root, configFile: path.join(root, 'vite.config.ts'), preview: {
    host: '127.0.0.1', port: 0, proxy: { '/api': { target: backend, ws: true, changeOrigin: false } },
  } });
  const origin = `http://127.0.0.1:${web.httpServer.address().port}`;
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1,
    colorScheme: 'light', reducedMotion: 'reduce', locale: 'zh-CN',
    serviceWorkers: 'block', timezoneId: 'UTC',
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return /^https?:$/.test(url.protocol) && url.origin !== origin ? route.abort() : route.continue();
  });

  const password = randomUUID();
  const initialize = await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: {
    origin, 'x-bootstrap-secret': (await readFile(secretFile, 'utf8')).trim(),
  }, data: { adminPassword: password } });
  assert.equal(initialize.status(), 201);
  const login = await context.request.post(`${origin}/api/v1/auth/password/login`, { headers: { origin }, data: { password } });
  assert.equal(login.status(), 200);
  const session = await login.json();
  await fixtureBrowserDomain(context.request, origin, session, 'setPreferences', { operationId: randomUUID(), changes: [
    { key: 'uiLanguage', value: 'zh-CN', expected: null },
    { key: 'userName', value: '演示账号', expected: null },
  ] });

  const headers = { origin, 'x-wangke-data-epoch': session.epoch };
  const created = await context.request.post(`${origin}/api/v1/resources/folders`, { headers, data: { name: folderName } });
  assert.ok(created.ok(), await created.text());
  const { id } = await created.json();
  for (const [name, text] of notes) {
    const saved = await context.request.put(`${origin}/api/v1/projects/${id}/text?path=${encodeURIComponent(name)}`, {
      headers, data: { text, expectedRevision: null },
    });
    assert.ok(saved.ok(), await saved.text());
  }
  // Index the reader demo through the same command as an editor save, without a background worker.
  const listing = await context.request.get(`${origin}/api/v1/resources?projectId=${id}&path=`, { headers });
  assert.ok(listing.ok(), await listing.text());
  const { courseId } = (await listing.json()).entries.find(entry => entry.name === noteName);
  assert.ok(courseId);
  const note = notes[0][1];
  await fixtureBrowserDomain(context.request, origin, session, 'resourceCommand', { operationId: randomUUID(),
    operation: { kind: 'saveMarkdown', courseId, expected: note, text: note },
  });

  // The old IndexedDB mirror is no longer read by the dashboard.
  const today = new Date().toISOString().slice(0, 10);
  const days = Array.from({ length: 365 }, (_, offset) => {
    const date = new Date(Date.parse(today) - offset * 86_400_000).toISOString().slice(0, 10);
    const weekday = new Date(date).getUTCDay();
    if (offset >= 5 && (offset % 13 === 0 || (weekday === 0 || weekday === 6) && offset % 3 !== 0)) return [];
    return [{ id: randomUUID(), table: 'studyDays', key: date, before: null, after: {
      date, seconds: (15 + (offset * 37) % 112) * 60, updatedAt: Date.now(),
    } }];
  }).flat();
  await seedFixtureRecords(directory, session.user.id, days);

  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const images = new Map();
  const capture = async (name) => {
    await page.mouse.move(1400, 870);
    await page.evaluate(() => document.fonts.ready);
    images.set(name, await page.screenshot({ animations: 'disabled' }));
  };
  const entry = (name) => page.getByTestId('resource-entry').filter({ hasText: name });

  await page.goto(`${origin}/#/library`);
  await entry(folderName).locator('.resource-open').click();
  for (const [name] of notes) await entry(name).waitFor();
  await page.waitForFunction(count => {
    const covers = [...document.querySelectorAll('[data-testid="resource-list"] .finder-document img')];
    return covers.length === count && covers.every(img => img.complete && img.naturalWidth > 0);
  }, notes.length);
  await capture('library.png');

  await entry(noteName).locator('.resource-open').click();
  const reader = page.getByTestId('material-reader');
  await reader.getByText('例题：沿坐标轴拉伸', { exact: true }).waitFor({ timeout: 15_000 }).catch(async (error) => {
    throw new Error(`Reader did not render at ${new URL(page.url()).hash}: ${await page.locator('body').innerText()}`, { cause: error });
  });
  await reader.locator('table').waitFor();
  await capture('reader.png');

  await page.goto(`${origin}/#/settings/study`);
  const study = page.getByTestId('settings-modal');
  await study.getByTestId('study-range-1y').click();
  await page.waitForFunction(() => {
    const calendar = document.querySelector('[data-testid="settings-modal"] [data-testid="heat-cells"]');
    return calendar?.querySelectorAll('[data-testid="heat-cell"]').length === 53 * 7 &&
      calendar.querySelectorAll('[data-testid="heat-cell"][data-level="4"]').length > 0;
  });
  await capture('study.png');

  assert.deepEqual(errors, [], 'Screenshots must render without uncaught page errors');
  await mkdir(output, { recursive: true });
  for (const [name, image] of images) await writeFile(new URL(name, output), image);
  console.log(`Updated ${[...images.keys()].join(', ')} in docs/images/ (1440 × 900).`);
} finally {
  await browser?.close();
  await web?.close();
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
