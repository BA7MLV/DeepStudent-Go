import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, devices, webkit } from 'playwright';
import { createServer } from 'vite';

const directory = await mkdtemp(path.join(os.tmpdir(), 'chat-haptics-'));
const fixture = `
import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import ChatAddMenu from '/src/components/ChatAddMenu.tsx';
import ReasoningEffortSlider from '/src/components/ReasoningEffortSlider.tsx';
import { useCourseChat } from '/src/store/courseChat.ts';
import '/src/i18n/index.ts';
import '/src/theme.css';
import '/src/transitions.css';

window.changes = { search: [], depth: [] };
useCourseChat.setState({ webSearchEnabled: false, loading: false, savingCapabilities: false,
  setWebSearchEnabled(value) {
    window.changes.search.push(value);
    useCourseChat.setState({ webSearchEnabled: value });
  }
});
window.disableSearch = () => useCourseChat.setState({ savingCapabilities: true });
function Slider() {
  const [value, setValue] = useState('off');
  return h(ReasoningEffortSlider, { value, onChange: next => { window.changes.depth.push(next); setValue(next); } });
}
createRoot(document.querySelector('main')).render(h(MemoryRouter, null, h(ChatAddMenu), h(Slider)));
`;

const web = await createServer({ root: path.resolve('apps/web'), cacheDir: path.join(directory, 'vite'), plugins: [{
  name: 'chat-haptics-fixture',
  resolveId: id => id === '/__haptics-entry.js' ? '\0chat-haptics' : undefined,
  load: id => id === '\0chat-haptics' ? fixture : undefined,
  configureServer(server) {
    server.middlewares.use('/__haptics', (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><html lang="zh-CN" data-wangke="1"><meta name="viewport" content="width=device-width,initial-scale=1"><main style="margin:300px auto 0;width:300px"></main><script type="module" src="/__haptics-entry.js"></script></html>');
    });
  },
}], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false } });

async function open(browser, options, mockVibration = false) {
  const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce', ...options });
  if (mockVibration) await context.addInitScript(() => {
    window.pulses = [];
    Object.defineProperty(navigator, 'vibrate', { value: duration => window.pulses.push(duration) });
  });
  const page = await context.newPage();
  await page.goto(new URL('/__haptics', web.resolvedUrls.local[0]).href);
  const add = page.getByTestId('chat-add');
  await add.tap();
  const search = page.getByRole('switch', { name: '联网搜索', exact: true });
  await search.waitFor();
  return { context, page, search };
}

let chrome, safari;
try {
  await web.listen();
  chrome = await chromium.launch();
  const android = await open(chrome, devices['Pixel 7'], true);
  const { page, search, context } = android;
  const searchLabel = page.getByTestId('chat-web-search-switch').getByText('联网搜索', { exact: true });
  await searchLabel.tap();
  assert.equal(await search.isChecked(), true);
  assert.deepEqual(await page.evaluate(() => window.pulses), [15]);
  await search.press('Space');
  assert.equal(await search.isChecked(), false);
  assert.deepEqual(await page.evaluate(() => window.changes.search), [true, false]);
  assert.deepEqual(await page.evaluate(() => window.pulses), [15], 'keyboard is silent');
  await page.evaluate(() => window.disableSearch());
  assert.equal(await search.isDisabled(), true);
  await searchLabel.tap({ force: true });
  assert.deepEqual(await page.evaluate(() => window.pulses), [15], 'disabled is silent');
  await page.keyboard.press('Escape');
  await search.waitFor({ state: 'hidden' });

  const slider = page.getByRole('slider', { name: '思考深度' });
  const box = await slider.boundingBox();
  const thumb = await slider.evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--reasoning-thumb-size')));
  const max = Number(await slider.getAttribute('max'));
  const point = value => ({ x: box.x + thumb / 2 + (box.width - thumb) * value / max, y: box.y + box.height / 2 });
  const cdp = await context.newCDPSession(page);
  const touch = (type, value) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: value === undefined ? [] : [point(value)] });
  await touch('touchStart', 0);
  for (const value of [0.2, 0.8, 1.2, 1.9, 2.1, 1.8]) await touch('touchMove', value);
  assert.deepEqual(await page.evaluate(() => window.pulses), [15, 10, 10], 'one pulse per new detent, none for motion within it');
  assert.deepEqual(await page.evaluate(() => window.changes.depth), [], 'dragging only previews depth');
  await touch('touchEnd');
  assert.equal(await slider.inputValue(), '2');
  assert.equal(await page.evaluate(() => window.changes.depth.length), 1);
  await touch('touchStart', 2);
  await touch('touchMove', 3.1);
  await touch('touchCancel');
  assert.equal(await slider.inputValue(), '2');
  assert.equal(await page.evaluate(() => window.changes.depth.length), 1, 'cancelled drag does not save');
  await slider.press('Home');
  const start = point(0), end = point(2);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
  assert.equal(await slider.inputValue(), '2');
  assert.deepEqual(await page.evaluate(() => window.pulses), [15, 10, 10, 10], 'release, keyboard and mouse do not add pulses');
  await context.close();

  safari = await webkit.launch();
  const ios = await open(safari, devices['iPhone 15']);
  assert.equal(await ios.search.getAttribute('switch'), '');
  const iosLabel = ios.page.getByTestId('chat-web-search-switch').getByText('联网搜索', { exact: true });
  const hit = await iosLabel.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const target = document.elementFromPoint(x + width / 2, y + height / 2);
    return target?.matches('input[type="checkbox"][switch]');
  });
  assert.equal(hit, true, 'touch hits the actual native switch rather than its label');
  await ios.search.tap();
  assert.equal(await ios.search.isChecked(), true);
  await ios.search.press('Space');
  assert.equal(await ios.search.isChecked(), false);
  assert.deepEqual(await ios.page.evaluate(() => window.changes.search), [true, false], 'one state update per touch or keyboard press');
  await ios.page.keyboard.press('Escape');
  await ios.search.waitFor({ state: 'hidden' });
  const iosSlider = ios.page.getByRole('slider', { name: '思考深度' });
  const iosBox = await iosSlider.boundingBox();
  await iosSlider.tap({ position: { x: iosBox.width - 8, y: iosBox.height / 2 } });
  assert.equal(await iosSlider.inputValue(), await iosSlider.getAttribute('max'));
  assert.equal(await ios.page.evaluate(() => window.changes.depth.length), 1, 'the iOS fallback does not intercept the range');
  await ios.context.close();
  console.log('PASS: touch-only feedback, slider detents and commit/cancel, iPhone native switch hit target and keyboard behavior. Physical haptics are not measurable in Playwright.');
} finally {
  await Promise.all([chrome?.close(), safari?.close(), web.close()]);
  await rm(directory, { recursive: true, force: true });
}
