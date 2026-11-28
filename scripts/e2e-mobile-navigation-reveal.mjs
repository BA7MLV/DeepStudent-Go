import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';

// Isolated storage and mocked network: never sends a model request or touches user conversations.
const base = process.env.BASE_URL || 'http://localhost:5194';
const out = process.env.SHOTS || 'test-results/mobile-navigation-reveal';
await mkdir(out, { recursive: true });
const browser = await (process.env.BROWSER === 'webkit' ? webkit : chromium).launch({
  ...(process.env.BROWSER === 'webkit' ? {} : { channel: 'chrome' }), headless: true,
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const errors = [];
const startupWarnings = [];
let phase = 'boot';
page.on('pageerror', error => {
  // Existing WebKit warning also reproduces with the reveal CSS removed, before navigation opens.
  // Keep it visible, and still fail if the same warning occurs during any navigation interaction.
  if (process.env.BROWSER === 'webkit' && ['reload seeded chat', 'fill seeded chat'].includes(phase)
    && error.message === 'ResizeObserver loop completed with undelivered notifications.') {
    startupWarnings.push(error.message);
    console.warn('Existing WebKit chat-load warning:', error.message);
    return;
  }
  errors.push(error.message);
  console.error('pageerror', phase, page.viewportSize(), new URL(page.url()).hash, error.message);
});
await page.route('**/api/v1/**', route => route.fulfill({ json: { cloud: false } }));
await page.route('https://models.dev/**', route => route.fulfill({ json: {} }));
await page.addInitScript(() => {
  localStorage.setItem('wangke-settings', JSON.stringify({ version: 5, state: { theme: 'light', uiLanguage: 'zh-CN' } }));
  window.loadTestModule = path => {
    const entry = performance.getEntriesByType('resource').findLast(entry => new URL(entry.name).pathname === path);
    return import(entry?.name ?? path);
  };
});

const drawer = page.getByRole('dialog', { name: 'DeepStudent Go', exact: true });
const opener = page.getByTestId('nav-rail-open');
const input = page.getByRole('textbox', { name: '给 AI 助手发送消息' });
const waitMotion = () => page.waitForFunction(() => {
  const nodes = document.querySelectorAll('.app-navigation-workspace, .app-nav-content, .app-nav-drawer');
  return [...nodes].every(node => node.getAnimations().every(a => a.playState !== 'running' && a.playState !== 'pending'));
});
async function open() {
  await opener.click();
  await drawer.waitFor();
  await waitMotion();
  assert.equal(await opener.getAttribute('aria-expanded'), 'true');
  assert.equal(await drawer.getAttribute('id'), await opener.getAttribute('aria-controls'));
}
async function closed({ focus = false } = {}) {
  await page.locator('.app-nav-backdrop').waitFor({ state: 'detached' });
  await waitMotion();
  assert.equal(await page.locator('.app-navigation-shell').getAttribute('data-nav-open'), 'false');
  assert.equal(await page.locator('.app-navigation-workspace').evaluate(el => el.inert), false);
  assert.equal(await page.locator('.app-navigation-workspace').evaluate(el => getComputedStyle(el).transform), 'none');
  if (focus) await page.waitForFunction(() => document.activeElement === document.querySelector('[data-testid="nav-rail-open"]'));
}
async function geometry(label) {
  const rects = await page.evaluate(() => {
    const workspace = document.querySelector('.app-navigation-workspace');
    const dialog = document.querySelector('.app-nav-drawer');
    const brand = dialog.querySelector('.drawer__heading');
    const w = workspace.getBoundingClientRect();
    const d = dialog.getBoundingClientRect();
    const r = brand.getBoundingClientRect();
    return {
      viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
      left: w.x, top: w.y, width: workspace.offsetWidth, scale: w.width / workspace.offsetWidth,
      brandRight: r.right, brandBottom: r.bottom,
      navWidth: d.width, navLeft: d.x, navBottom: d.bottom, height: innerHeight,
      inert: workspace.inert, radius: getComputedStyle(workspace).borderTopLeftRadius,
      centerOffset: (workspace.offsetHeight - w.height) / 2,
    };
  });
  assert(Math.abs(rects.left - rects.navWidth) < 1, `${label}: workspace starts at navigation's edge`);
  assert(rects.navLeft >= -1 && rects.navBottom <= rects.height + 1, `${label}: sidebar fits viewport`);
  assert(rects.viewport - rects.left >= 55, `${label}: at least 56px of the page remains tappable`);
  assert(Math.abs(rects.scale - 0.96) < 0.001, `${label}: the cover scales without reflow`);
  assert(Math.abs(rects.top - rects.centerOffset) < 1, `${label}: the cover stays vertically centered`);
  assert(parseFloat(rects.radius) > 0, `${label}: the cover has rounded corners`);
  assert(rects.brandRight <= rects.left + 0.5 && rects.brandBottom <= rects.top + 0.5,
    `${label}: the sidebar brand stays behind the cover instead of peeking above its edge`);
  assert.equal(rects.width, rects.viewport, `${label}: workspace retains original layout width`);
  assert.equal(rects.scrollWidth, rects.viewport, `${label}: no document horizontal overflow`);
  assert.equal(rects.inert, true, `${label}: page is inert while navigation is open`);
  const close = await drawer.getByRole('button', { name: '关闭导航' }).boundingBox();
  assert(close.width >= 44 && close.height >= 44, `${label}: close target remains touch-sized`);
  assert.equal(await page.locator('.app-navigation-workspace').evaluate(el => getComputedStyle(el).filter), 'none');
}

try {
  await page.goto(`${base}/#/`);
  await input.waitFor();
  await page.waitForFunction(() => !document.querySelector('textarea.course-chat__input').disabled);
  await page.evaluate(async () => {
    const { db } = await window.loadTestModule('/src/store/db.ts');
    const createdAt = Date.now();
    await db.chatSessions.add({ id: 91001, videoId: '__library_assistant__', title: '导航保活测试', createdAt });
    await db.chats.bulkAdd(Array.from({ length: 32 }, (_, i) => ({
      sessionId: 91001, videoId: '__library_assistant__', role: 'user',
      content: `第 ${i + 1} 条测试消息\n用于检查侧栏开合时阅读位置保持不变。`, createdAt: createdAt + i,
    })));
  });
  phase = 'reload seeded chat';
  await page.reload();
  await page.getByTestId('course-chat-messages').waitFor();
  await page.waitForFunction(() => !document.querySelector('textarea.course-chat__input').disabled);
  phase = 'fill seeded chat';
  await input.fill('不要发送：侧栏开合保留草稿');
  await page.getByTestId('course-chat-messages').evaluate(el => {
    el.scrollTop = 160;
    window.savedMessages = el;
    window.savedScroll = el.scrollTop;
    window.savedInput = document.querySelector('textarea.course-chat__input');
  });
  assert(await page.evaluate(() => window.savedScroll > 0), 'fixture has scrollable messages');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  phase = 'open and keyboard';
  await open();
  await geometry('phone');
  await page.screenshot({ path: `${out}/light-open.png` });
  await page.evaluate(() => document.querySelector('textarea.course-chat__input').focus());
  assert.equal(await input.evaluate(el => document.activeElement === el), false, 'background cannot steal focus');
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    assert(await drawer.evaluate(el => el.contains(document.activeElement)), 'Tab stays in navigation');
  }
  await page.keyboard.press('Escape');
  await page.locator('.app-nav-content[data-exiting]').waitFor();
  assert.equal(await drawer.isVisible(), true, 'sidebar stays mounted for the return transition');
  await closed({ focus: true });
  assert.equal(await input.inputValue(), '不要发送：侧栏开合保留草稿');
  assert(await page.evaluate(() => window.savedInput === document.querySelector('textarea.course-chat__input')
    && window.savedMessages === document.querySelector('[data-testid="course-chat-messages"]')
    && window.savedMessages.scrollTop === window.savedScroll), 'same composer, messages DOM and scroll offset survive');
  await page.screenshot({ path: `${out}/light-closed.png` });

  await open();
  await page.touchscreen.tap(380, 400);
  await closed({ focus: true });
  await open();
  await drawer.getByRole('button', { name: '关闭导航' }).click();
  await closed({ focus: true });

  // Nested overlays must close independently, not dismiss the entire navigation.
  phase = 'nested overlays';
  await open();
  await page.getByTestId('nav-rail-account').click();
  await page.getByRole('menu').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  assert.equal(await drawer.isVisible(), true);
  await page.getByTestId('nav-rail-account').click();
  await page.getByRole('menu').waitFor();
  const brand = await drawer.getByTestId('app-brand').boundingBox();
  // A modal popover makes its outside targets inert; tap the coordinates as a user would.
  await page.touchscreen.tap(brand.x + brand.width / 2, brand.y + brand.height / 2);
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  assert.equal(await drawer.isVisible(), true, 'clicking outside a nested menu does not close navigation');
  await page.getByTestId('nav-rail-account').click();
  await page.getByTestId('account-menu-archived').click();
  await page.getByTestId('archived-sessions-dialog').waitFor();
  await page.getByRole('button', { name: '关闭已归档', exact: true }).click();
  await page.getByTestId('archived-sessions-dialog').waitFor({ state: 'hidden' });
  assert.equal(await drawer.isVisible(), true, 'closing nested archive returns to navigation');
  const originUrl = page.url();
  const originTransform = await page.locator('.app-navigation-workspace').evaluate(el => {
    window.savedNavigation = document.querySelector('.app-nav-drawer');
    return getComputedStyle(el).transform;
  });
  await page.getByTestId('nav-rail-settings').click();
  await page.getByTestId('settings-modal').waitFor();
  assert.equal(page.url(), originUrl, 'settings does not navigate away from its originating page');
  assert.equal(await page.locator('.app-navigation-shell').getAttribute('data-nav-open'), 'true');
  assert.equal(await page.locator('.app-navigation-workspace').evaluate(el => getComputedStyle(el).transform), originTransform,
    'opening settings preserves the pushed workspace instead of returning to the home canvas');
  assert(await page.evaluate(() => window.savedNavigation === document.querySelector('.app-nav-drawer')),
    'opening settings keeps the same sidebar mounted');
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    assert(await page.getByTestId('settings-modal').evaluate(el => el.contains(document.activeElement)), 'Tab stays in settings, not the underlying navigation');
  }
  await page.screenshot({ path: `${out}/settings-over-navigation.png` });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-testid="nav-rail-settings"]'));
  await geometry('after settings');
  // Esc closes only the top settings layer; a later Esc may dismiss navigation.
  await page.getByTestId('nav-rail-settings').click();
  await page.getByTestId('settings-modal').waitFor();
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
  await geometry('after settings Escape');
  await page.getByTestId('nav-rail-settings').click();
  await page.getByTestId('settings-modal').waitFor();
  await page.touchscreen.tap(40, 40);
  await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
  await geometry('after settings outside dismissal');
  await page.keyboard.press('Escape');
  await closed({ focus: true });
  assert.equal(await input.inputValue(), '不要发送：侧栏开合保留草稿');

  // Both destinations and Recent preserve existing navigation behavior.
  phase = 'destinations';
  await open();
  await page.getByTestId('nav-rail-home').click();
  await page.waitForURL('**/#/library');
  await closed();
  await open();
  await page.getByTestId('chat-recent-91001').click();
  await page.waitForURL('**/#/');
  await closed();
  assert.equal(await input.inputValue(), '不要发送：侧栏开合保留草稿');

  for (const [width, height] of [[320, 568], [768, 1024], [852, 393], [900, 700]]) {
    phase = `resize ${width}x${height}`;
    await page.setViewportSize({ width, height });
    await open();
    await geometry(`${width}x${height}`);
    if (width > 760) {
      await page.getByTestId('nav-rail-settings').click();
      await page.getByTestId('settings-modal').waitFor();
      assert.equal(await page.locator('.app-navigation-shell').getAttribute('data-nav-open'), 'true', 'tablet settings Modal also preserves navigation');
      await page.keyboard.press('Escape');
      await page.getByTestId('settings-modal').waitFor({ state: 'hidden' });
      await geometry(`${width}x${height} after settings`);
    }
    await page.keyboard.press('Escape');
    await closed({ focus: true });
  }

  phase = 'dark phone';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(async () => (await window.loadTestModule('/src/store/settings.ts')).useSettings.getState().update({ theme: 'dark' }));
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await open();
  await geometry('dark phone');
  await page.screenshot({ path: `${out}/dark-open.png` });

  // Resizing while open cancels mobile navigation and does not reopen it on return.
  phase = 'desktop breakpoint';
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.getByTestId('nav-rail').waitFor();
  await closed();
  await page.getByTestId('nav-rail-toggle').click();
  await page.getByTestId('nav-rail-compact').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await opener.waitFor();
  await closed();

  // Interrupt an entry with a close, then reopen: no stale classes, overlays or transforms.
  phase = 'interrupted entry';
  await opener.click();
  await drawer.getByRole('button', { name: '关闭导航' }).click({ force: true });
  await closed({ focus: true });
  await open();
  await geometry('reopened');
  await page.keyboard.press('Escape');
  await closed();

  phase = 'small font';
  await page.evaluate(async () => (await window.loadTestModule('/src/store/settings.ts')).useSettings.getState().update({ fontScale: 'small' }));
  await page.setViewportSize({ width: 320, height: 568 });
  await open();
  await geometry('small font on narrow phone');
  await page.keyboard.press('Escape');
  await closed();
  await page.evaluate(async () => (await window.loadTestModule('/src/store/settings.ts')).useSettings.getState().update({ fontScale: 'standard' }));

  phase = 'reduced motion';
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open();
  await geometry('reduced motion');
  const transitions = await page.locator('.app-navigation-workspace, .app-nav-content, .app-nav-drawer').evaluateAll(nodes =>
    nodes.map(el => getComputedStyle(el).transitionDuration));
  assert(transitions.every(value => value.split(',').every(v => parseFloat(v) === 0)), 'reduced motion disables all navigation transitions');
  await page.keyboard.press('Escape');
  await closed({ focus: true });
  assert.deepEqual(errors, []);
  console.log('PASS: mobile slide cover, draft/scroll/DOM retention, focus trap/restore, tap/Escape/button dismiss, nested overlays, settings, destinations/Recent, breakpoints, themes, interrupted entry and reduced motion.');
  if (startupWarnings.length) console.log(`WebKit pre-navigation chat-load warnings: ${startupWarnings.length}`);
} finally {
  await browser.close();
}
