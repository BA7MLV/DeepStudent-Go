import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

/**
 * LoadingButton 的 Spinner 计时规则（300ms 延迟 + 500ms 最短停留）。
 *
 * 只挂组件本身，不起 API、不碰 store：按钮只对 `loading` prop 负责，
 * 快路径不闪圈、慢路径按时出圈、露脸后停满最短停留，这三条与后端无关。
 * 断言的阈值从组件导出的常量读（window.__timing），改阈值时这里跟着走。
 */
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loading-button-'));
Object.assign(process.env, { NODE_ENV: 'test' });
let vite, browser;
try {
  vite = await createServer({
    root: path.resolve('apps/web'),
    // 不读 apps/web/vite.config.ts：夹具只依赖 react/@heroui，避免整包应用图进预打包扫描
    configFile: false,
    cacheDir: path.join(directory, 'vite-cache'),
    optimizeDeps: { entries: ['/__loading_button'] },
    plugins: [{
      name: 'loading-button-fixture',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== '/__loading_button') return next();
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html><html><body><div id="root"></div>' +
            '<script type="module" src="/__loading_button_module"></script></body></html>');
        });
      },
      resolveId(id) { return id === '/__loading_button_module' ? id : undefined; },
      load(id) {
        if (id !== '/__loading_button_module') return undefined;
        return `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { LoadingButton, BUTTON_SPINNER_DELAY_MS, BUTTON_SPINNER_MIN_VISIBLE_MS } from '/src/ui/loading-button.tsx';
          window.__timing = { delay: BUTTON_SPINNER_DELAY_MS, minVisible: BUTTON_SPINNER_MIN_VISIBLE_MS };
          function Fixture() {
            const [busy, setBusy] = useState(false);
            window.__setBusy = value => setBusy(value);
            return React.createElement(LoadingButton,
              { loading: busy, variant: 'primary', 'data-testid': 'submit', onPress: () => {} },
              '保存设置');
          }
          createRoot(document.getElementById('root')).render(React.createElement(Fixture));
        `;
      },
    }],
    server: { host: '127.0.0.1', port: 0, watch: { ignored: ['**/*'] }, hmr: false },
  });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/__loading_button`);

  const button = page.getByTestId('submit');
  const spinner = page.getByTestId('button-spinner');
  await button.waitFor();
  const timing = await page.evaluate(() => window.__timing);
  assert.deepEqual(timing, { delay: 300, minVisible: 500 }, '计时常量与规则保持一致');
  const idleWidth = (await button.boundingBox()).width;
  assert.equal(await spinner.count(), 0, '空闲时没有圈');

  // 快路径：loading 只持续 200ms，一个圈都不出 —— 出了就是闪烁
  await page.evaluate(() => window.__setBusy(true));
  assert.equal(await button.isDisabled(), true, '处理中禁用，防重复提交不经过闸门');
  await page.waitForTimeout(150);
  assert.equal(await spinner.count(), 0, '300ms 内结束的等待不显示 Spinner');
  await page.evaluate(() => window.__setBusy(false));
  assert.equal(await button.isDisabled(), false, '结束后恢复可按');
  assert.equal(await spinner.count(), 0);

  // 慢路径：延迟期满后出圈，文案与宽度不动
  await page.evaluate(() => window.__setBusy(true));
  assert.equal(await button.isDisabled(), true);
  await spinner.waitFor({ timeout: 2000 });
  assert.equal(await button.innerText(), '保存设置', '处理中标签保持原样');
  const busyWidth = (await button.boundingBox()).width;
  assert.equal(busyWidth, idleWidth, '出圈不改变按钮宽度');

  // 最短停留：忙一结束就收 loading，圈也要补满 500ms 再走
  await page.evaluate(() => window.__setBusy(false));
  assert.equal(await button.isDisabled(), false, '动作完成即恢复可按，不等圈收场');
  await page.waitForTimeout(200);
  assert.equal(await spinner.count(), 1, '露过脸的 Spinner 至少停满 500ms');
  await spinner.waitFor({ state: 'detached', timeout: 2000 });
  assert.equal(await spinner.count(), 0);

  assert.deepEqual(errors, [], 'no browser errors');
  console.log('ok - LoadingButton spinner: no flicker under 300ms, appears after delay, held for minimum, label and width unchanged');
} finally {
  await browser?.close();
  await vite?.close();
  fs.rmSync(directory, { recursive: true, force: true });
}
