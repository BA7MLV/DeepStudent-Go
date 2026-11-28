import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';

const directory = await mkdtemp(path.join(tmpdir(), 'navigation-slide-cover-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory,
  FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const api = buildServer({ dbPath: path.join(directory, 'db.sqlite') });
let web, browser;
try {
  process.env.WANGKE_API_PROXY = await api.listen({ host: '127.0.0.1', port: 0 });
  web = await createServer({ root: path.resolve('apps/web'), cacheDir: path.join(directory, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false } });
  await web.listen();
  const origin = `http://127.0.0.1:${web.httpServer.address().port}`;
  browser = await (process.env.BROWSER === 'webkit' ? webkit : chromium).launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block', hasTouch: true });
  await context.route('https://**', route => route.abort());
  const password = 'navigation-test-123';
  assert.equal((await context.request.post(`${origin}/api/v1/bootstrap/initialize`, { headers: {
    'x-bootstrap-secret': (await readFile(process.env.BOOTSTRAP_SECRET_FILE, 'utf8')).trim(),
  }, data: { adminPassword: password } })).status(), 201);
  assert.equal((await context.request.post(`${origin}/api/v1/auth/password/login`, { data: { password } })).status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(origin);
  await page.getByTestId('course-chat-page').waitFor({ timeout: 60000 });
  const chat = await page.getByTestId('course-chat-page').elementHandle();
  // Slow the motion to reliably sample the moving edge and reveal mid-travel.
  const slow = await page.addStyleTag({ content: ':root { --nav-slide-duration: 700ms; }' });
  const workspace = page.locator('.app-navigation-workspace');
  const edge = () => workspace.evaluate(el => el.getBoundingClientRect().left);
  const atEdge = x => page.waitForFunction(x => Math.abs(document.querySelector('.app-navigation-workspace').getBoundingClientRect().left - x) < 0.5, x);
  const toggle = page.getByTestId('nav-rail-toggle');
  const rail = page.getByTestId('nav-rail');
  const railWidth = (await rail.boundingBox()).width;
  await toggle.focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(([min, max]) => {
    const workspace = document.querySelector('.app-navigation-workspace');
    const x = workspace.getBoundingClientRect().left;
    const rail = document.querySelector('.page-shell__rail');
    return x > min && x < max && rail.contains(document.elementFromPoint(x - 5, 160))
      && workspace.contains(document.elementFromPoint(x + 5, 160));
  }, [70, railWidth - 10]);
  assert.equal((await page.getByTestId('nav-rail-compact').boundingBox()).width, railWidth, 'the desktop rail never shrinks');
  assert(await toggle.evaluate(el => el === document.activeElement), 'the desktop toggle keeps keyboard focus');
  await atEdge(60);
  assert.equal(await page.locator('.page-shell__recent').evaluate(el => el.inert), true);
  assert(await chat.evaluate(el => el.isConnected), 'collapsing the sidebar does not remount the page');
  await page.getByTestId('nav-rail-home').click();
  await page.waitForURL('**/#/library');
  await page.getByTestId('resource-list').waitFor();
  assert.equal(await edge(), 60, 'the compact state persists across navigation');
  await toggle.click();
  await atEdge(railWidth);

  await page.setViewportSize({ width: 390, height: 844 });
  const opener = page.getByTestId('nav-rail-open');
  const drawer = page.locator('.app-nav-drawer');
  const backdrop = page.locator('.app-nav-backdrop');
  const checkMobileMidpoint = () => page.waitForFunction(() => {
    const workspace = document.querySelector('.app-navigation-workspace');
    const drawer = document.querySelector('.app-nav-drawer');
    const content = document.querySelector('.app-nav-content');
    if (!drawer || !content) return false;
    const edge = workspace.getBoundingClientRect().left;
    const { left, width } = drawer.getBoundingClientRect();
    if (edge < 70 || edge > width - 35) return false;
    const { clipPath, opacity } = getComputedStyle(content);
    const exposed = Number(clipPath.match(/100%\s*-\s*([\d.]+)px/)?.[1]);
    return Math.abs(left) < 0.5 && workspace.offsetWidth === innerWidth
      && Math.abs(exposed - edge) < 1 && opacity === '1';
  });
  await opener.click();
  await checkMobileMidpoint();
  const navWidth = (await drawer.boundingBox()).width;
  await atEdge(navWidth);
  assert.equal(await workspace.evaluate(el => el.inert), true);
  await page.getByTestId('nav-rail-account').click();
  const accountMenu = page.getByRole('menu');
  await accountMenu.waitFor();
  await page.keyboard.press('Escape');
  await accountMenu.waitFor({ state: 'hidden' });
  assert.equal(await edge(), navWidth, 'closing the account menu leaves the slide cover open');
  await page.getByTestId('nav-rail-settings').click();
  const settings = page.getByTestId('settings-modal');
  await settings.waitFor();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  assert.equal(await edge(), navWidth, 'closing settings leaves the slide cover open');
  await page.keyboard.press('Escape');
  await checkMobileMidpoint();
  await backdrop.waitFor({ state: 'detached' });
  await atEdge(0);
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-testid="nav-rail-open"]'));
  assert.equal(await workspace.evaluate(el => el.inert), false);

  await slow.evaluate(el => el.remove());
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  await opener.click();
  await atEdge(navWidth);
  assert.equal(await page.locator('.app-nav-content').evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  await page.touchscreen.tap(380, 420);
  await backdrop.waitFor({ state: 'detached' });
  await atEdge(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await toggle.click();
  await atEdge(60);
  assert.equal(await workspace.evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  console.log('PASS: desktop and mobile slide-cover geometry, navigation, focus and reduced motion.');
} finally {
  await browser?.close();
  await web?.close();
  await api.close();
  await rm(directory, { recursive: true, force: true });
}
