// Run against Vite: BASE_URL=http://localhost:5188 node scripts/e2e-icons.mjs
// Isolated browser context: no changes to the user's settings or library.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.BASE_URL || 'http://localhost:5188';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
const errors = [];
const warnings = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.text().includes('[Sym]')) warnings.push(message.text());
});

// 图标与登录无关：用一次性的假会话把 CloudGate 放行，页面里才有真实图标。
// 只按路径名分发在 **/api/ 之下：通配放宽到 /api/ 这一层会顺带命中 Vite 模块 /src/api/serverClient.ts。
await page.route('**/api/v1/**', (route) => {
  const { pathname } = new URL(route.request().url());
  if (pathname.endsWith('/cloud/status')) return route.fulfill({ json: { cloud: true } });
  if (pathname.endsWith('/bootstrap/status')) return route.fulfill({ json: { initialized: true } });
  if (pathname.endsWith('/auth/session')) {
    return route.fulfill({ json: { authenticated: true, user: { id: 'icons-e2e', name: 'Icons E2E' }, epoch: 'icons-e2e' } });
  }
  return route.fulfill({ json: {} });
});

try {
  await page.route('**/__icons-test', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<html><head><title>Tabler icon regression</title></head><body><div id="root"></div></body></html>',
  }));
  await page.goto(`${base}/__icons-test`);
  // Vite 把依赖预构建输出写到 node_modules 还是 apps/web/node_modules 取决于 npm 布局，
  // 所以按它写出的 _metadata.json 拼路径，而不是写死 /node_modules/.vite/deps。
  const viteDepsPath = await page.evaluate(async () => {
    const { default: refresh } = await import('/@react-refresh');
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => (type) => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    for (const base of ['/apps/web/node_modules/.vite/deps', '/node_modules/.vite/deps']) {
      const response = await fetch(`${base}/_metadata.json`).catch(() => null);
      const metadata = response?.ok ? await response.json().catch(() => null) : undefined;
      const bundled = Object.keys(metadata?.optimized ?? {});
      if (bundled.includes('react') && bundled.some((key) => key === 'react-dom/client' || key === 'react-dom_client')) return base;
    }
    throw new Error('Vite 依赖预构建产物（react / react-dom）未找到，先启动 dev server 或跑一次 vite build');
  });
  // 预构建文件名是说明符打平后的名字（react-dom/client → react-dom_client.js）。
  const toDepFile = (specifier) => specifier.replace(/[^a-zA-Z0-9_@.-]/g, '_');
  const counts = await page.evaluate(async ({ modules }) => {
    const load = (path) => import(path);
    const { default: refresh } = await load('/@react-refresh');
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => (type) => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { Sym, SYMBOL_NAMES } = await load('/src/ui/icons.tsx');
    const { playerLayoutIcons } = await load('/src/ui/player-icons.tsx');
    const { SuccessCheck } = await load('/src/components/motion.tsx');
    await load('/src/theme.css');
    await load('/src/transitions.css');
    // 组件与 react-dom 共用预构建里的那份 React 实例（否则 Invalid hook call）。
    const { default: React } = await load(modules.react);
    const { default: ReactDOM } = await load(modules.reactDom);
    const h = React.createElement;
    const mediaIcons = Object.entries(playerLayoutIcons).flatMap(([group, icons]) =>
      Object.entries(icons).map(([name, Icon]) => h(Icon, {
        key: `${group}.${name}`, 'data-media-icon': `${group}.${name}`,
        className: 'vds-icon', width: 24, height: 24,
      })));
    ReactDOM.createRoot(document.getElementById('root')).render(h('div', null,
      ...SYMBOL_NAMES.flatMap((name) => [false, true].map((filled) => h('span', {
        key: `${name}:${filled}`, 'data-symbol': name, 'data-filled': String(filled),
      }, h(Sym, { name, filled })))),
      ...mediaIcons,
      h(Sym, { name: 'star-half', filled: true, 'data-testid': 'kebab-filled' }),
      h(Sym, { name: 'check', filled: true, 'data-testid': 'filled-fallback' }),
      h(Sym, { name: 'cloud_upload', style: { fontSize: 40 }, 'data-testid': 'font-sized' }),
      h(Sym, { name: 'check', size: 18, 'data-testid': 'explicit-sized' }),
      h(Sym, { name: 'check', size: '2em', 'data-testid': 'string-sized' }),
      h(Sym, { name: 'check', size: 40, className: 'size-5', 'data-testid': 'class-sized' }),
      h(Sym, { name: 'check', decorative: false, role: 'img', 'aria-label': '已完成', 'data-testid': 'accessible' }),
      h('span', { 'data-testid': 'unknown' }, h(Sym, { name: 'unknown-icon-for-test' })),
      h(SuccessCheck, { size: 14, color: '#16a34a' }),
    ));
    return { symbols: SYMBOL_NAMES.length, media: mediaIcons.length };
  }, {
    modules: { react: `${viteDepsPath}/${toDepFile('react')}.js`, reactDom: `${viteDepsPath}/${toDepFile('react-dom/client')}.js` },
  });
  await page.getByTestId('class-sized').waitFor();
  // Kubai 已接管绝大多数符号；`highlighter` / `key_off` / `picture_as_pdf` 在 Kubai 无对应图标，保留 Tabler。
  const tablerSymbols = await page.locator('[data-symbol] > svg.tabler-icon').count();
  assert.equal(tablerSymbols, 6);
  assert.equal(await page.locator('[data-symbol] > svg.kubai-icon').count(), counts.symbols * 2 - 6);
  assert.equal(await page.locator('[data-media-icon].tabler-icon.vds-icon').count(), counts.media);
  const iconProblems = await page.locator('[data-symbol] > svg, [data-media-icon]').evaluateAll((icons) =>
    icons.flatMap((icon) => {
      const rect = icon.getBoundingClientRect();
      const issues = [];
      if (rect.width <= 0 || rect.height <= 0 || rect.width > 48 || rect.height > 48) issues.push('size');
      if (icon.getAttribute('aria-hidden') !== 'true' || icon.getAttribute('focusable') !== 'false') issues.push('accessibility');
      if (icon.classList.contains('kubai-line')) {
        // line 回退图标在基础线宽之上可能有加粗笔画，基础值仍是 ICON_STROKE；分层图标的线宽是内建设计，不检查。
        const widths = [...icon.querySelectorAll('[stroke-width]')].map((el) => parseFloat(el.getAttribute('stroke-width')));
        if (widths.length && Math.min(...widths) !== 1.75) issues.push('stroke');
      } else if (!icon.classList.contains('kubai-icon') && icon.getAttribute('fill') === 'none' && icon.getAttribute('stroke-width') !== '1.75') issues.push('stroke');
      return issues.length ? [{ name: icon.parentElement.dataset.symbol || icon.dataset.mediaIcon, issues }] : [];
    }));
  assert.deepEqual(iconProblems, []);
  for (const name of ['star', 'star_half', 'play', 'image', 'folder', 'mic', 'stop', 'pin']) {
    const filled = page.locator(`[data-symbol="${name}"][data-filled="true"] > svg`);
    assert.match(await filled.getAttribute('class'), /kubai-icon/);
    // 分层的实心表达是 soft 变体（抬升填充/加深轮廓），由 --ki-* CSS 变量驱动。
    assert.equal(await filled.evaluate((el) => el.style.getPropertyValue('--ki-l')), '72%',
      `${name} filled variant uses the Kubai soft variant`);
  }
  assert.match(await page.getByTestId('kebab-filled').getAttribute('class'), /kubai-icon/);
  assert.equal(await page.getByTestId('kebab-filled').evaluate((el) => el.style.getPropertyValue('--ki-l')), '72%');
  assert.notEqual(await page.getByTestId('filled-fallback').evaluate((el) => el.style.getPropertyValue('--ki-l')), '72%');
  assert.equal(await page.getByTestId('font-sized').getAttribute('width'), '1em');
  for (const [id, size] of [['font-sized', 40], ['explicit-sized', 18], ['string-sized', 32], ['class-sized', 20]]) {
    const rect = await page.getByTestId(id).boundingBox();
    assert.equal(rect.width, size, id);
    assert.equal(rect.height, size, id);
  }
  assert.equal(await page.getByTestId('accessible').getAttribute('aria-hidden'), null);
  assert.equal(await page.getByRole('img', { name: '已完成' }).count(), 1);
  assert.equal(await page.getByTestId('unknown').locator('svg').count(), 0);
  await page.waitForFunction(() => document.querySelector('.t-success-check')?.dataset.state === 'in');
  assert.equal(await page.locator('.t-success-check .kubai-icon-check').count(), 1);
  assert.equal(await page.locator('.t-success-check path').evaluate((path) =>
    parseFloat(getComputedStyle(path).strokeDasharray) > path.getTotalLength()), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings.pop(), /unknown-icon-for-test/);
  console.log(`PASS ${counts.symbols} symbol mappings (outline/filled), ${counts.media} player icons, sizing, accessibility and success check`);

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/#/`);
    await page.locator('svg.kubai-icon').first().waitFor();
    assert.equal(await page.locator('svg[class*="lucide"]').count(), 0);
    console.log(`PASS app at ${width}px`);
  }
  // 后端不在本地：页面发出的请求会以 transport 404 收场，图标回归不对此设断言。
  if (errors.length) console.log(`NOTE ${errors.length} uncaught page errors while rendering without a backend`);
  assert.deepEqual(warnings, []);
} finally {
  await browser.close();
}
