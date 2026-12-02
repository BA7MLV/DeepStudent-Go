import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Use the real components and Vite/Tailwind CSS without bootstrapping an account.
const fixture = `
  import React, { useRef, useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { Button, Dropdown, Drawer, Modal } from '@heroui/react';
  import { CascadeMenu } from '/src/ui/CascadeMenu';
  import { MotionTuner } from '/src/ui/MotionTuner';
  import { FeedbackHost, confirmDialog, toast } from '/src/ui/feedback';
  import { SkeletonReveal } from '/src/ui/skeleton';
  import ImagePreview from '/src/components/ImagePreview';
  import StudyAssistant from '/src/components/StudyAssistant';
  import ReasoningChain from '/src/components/ReasoningChain';
  import ToolTrace from '/src/components/ToolTrace';
  import { markImagePreviewPress } from '/src/components/imagePreviewSource';
  import { withRegionViewTransition } from '/src/utils/viewTransition';
  import '/src/theme.css';
  import '/src/transitions.css';
  import '/src/ui/sheet-motion.css';
  import '/src/view-transitions.css';
  function Fixture() {
    const [modal, openModal] = useState(false);
    const [drawer, openDrawer] = useState(false);
    const [preview, openPreview] = useState(false);
    const [loading, setLoading] = useState(true);
    const [assistant, openAssistant] = useState(false);
    const [tab, selectTab] = useState('subs');
    const [route, setRoute] = useState('First route');
    const region = useRef(null);
    const [calls, setCalls] = useState([{ id: 'first', name: 'search', status: 'done' }]);
    window.showRoute = value => withRegionViewTransition(region.current, 'page-workspace', () => setRoute(value));
    window.appendCall = () => setCalls(rows => [...rows, { id: 'second', name: 'search', status: 'done' }]);
    window.openModal = openModal;
    window.openDrawer = openDrawer;
    window.openPreview = openPreview;
    window.toast = toast;
    return <>
      <div style={{ margin: '80px' }}>
        <Button onPress={() => openModal(true)}>Open modal</Button>
        <Button onPress={() => openDrawer(true)}>Open drawer</Button>
        <Button onPress={() => void confirmDialog({ headline: 'Confirm fixture' })}>Open confirm</Button>
        <Button onPress={event => { markImagePreviewPress(event); openPreview(true); }}>Open preview</Button>
        <Button onPress={() => setLoading(!loading)}>Toggle loading</Button>
        <Dropdown><Dropdown.Trigger>Open menu</Dropdown.Trigger>
          <Dropdown.Popover placement="bottom start"><Dropdown.Menu aria-label="Dropdown fixture"><Dropdown.Item id="item">Item</Dropdown.Item></Dropdown.Menu></Dropdown.Popover>
        </Dropdown>
      </div>
      <div style={{ position: 'fixed', right: '14px', top: '170px' }}>
        <CascadeMenu ariaLabel="Cascade fixture" anchor="Cascade" items={[{ label: 'Folder', children: [{ label: 'Nested item' }] }]} />
      </div>
      <Modal.Root isOpen={modal} onOpenChange={openModal}><Modal.Backdrop><Modal.Container placement="center"><Modal.Dialog><Modal.Heading>Modal fixture</Modal.Heading></Modal.Dialog></Modal.Container></Modal.Backdrop></Modal.Root>
      <Drawer.Root isOpen={drawer} onOpenChange={openDrawer}><Drawer.Backdrop><Drawer.Content placement="right"><Drawer.Dialog><Drawer.Heading>Drawer fixture</Drawer.Heading></Drawer.Dialog></Drawer.Content></Drawer.Backdrop></Drawer.Root>
      <ImagePreview isOpen={preview} onOpenChange={openPreview} title="Preview fixture" />
      <StudyAssistant open={assistant} onOpenChange={openAssistant} activeTab={tab} onTabChange={selectTab} panelKeys={['subs', 'chat']} panels={{ subs: 'First panel', chat: 'Second panel' }} />
      <SkeletonReveal show={loading} skeleton={<span>Loading</span>}>{loading ? null : <ul>{Array.from({ length: 10 }, (_, i) => <li className="resource-tile" key={i}>Entry {i + 1}</li>)}</ul>}</SkeletonReveal>
      <ReasoningChain reasoning="Reasoning fixture" active={false} idleTitle="Accordion fixture" />
      <ToolTrace calls={calls} running />
      <main ref={region}>{route}</main>
      <FeedbackHost /><MotionTuner />
    </>;
  }
  createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture /></React.StrictMode>);
`;
const vite = await createServer({
  root: path.resolve('apps/web'), server: { host: '127.0.0.1', port: 0, watch: { ignored: ['**/*'] }, hmr: false },
  plugins: [{
    name: 'motion-fixture',
    configureServer(server) {
      server.middlewares.use('/__motion', async (_req, res) => {
        const html = await server.transformIndexHtml('/__motion', '<!doctype html><html><body style="--visual-viewport-height:100dvh"><div id="root"></div><script type="module" src="/src/__motion-fixture.tsx"></script></body></html>');
        res.setHeader('Content-Type', 'text/html'); res.end(html);
      });
    },
    resolveId(id) { if (id === '/src/__motion-fixture.tsx') return path.resolve('apps/web/src/__motion-fixture.tsx'); },
    load(id) { if (id.endsWith('/__motion-fixture.tsx')) return fixture; },
  }],
});

let browser;
try {
  await vite.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 750 } });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/__motion`);
  // 开发浮层吸在右上角，必须默认让位给弹层顶部按钮；测试再显式打开它。
  assert.equal(await page.locator('.motion-tuner').count(), 0);
  await page.getByRole('button', { name: 'Open menu' }).click();
  const menu = page.locator('.dropdown__popover');
  await menu.waitFor();
  const timing = await menu.evaluate(el => getComputedStyle(el).transitionDuration);
  assert.match(timing, /0\.36s.*0\.17s/);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });

  const cascade = page.getByRole('button', { name: 'Cascade fixture' });
  await cascade.focus();
  await cascade.press('ArrowDown');
  await page.getByRole('menuitem', { name: 'Folder' }).press('ArrowRight');
  const submenu = page.locator('[data-cm-menu="0"]');
  assert.equal(await submenu.evaluate(el => el.classList.contains('cm-menu--flipped-x')), true);
  const origin = await submenu.evaluate(el => [parseFloat(getComputedStyle(el).transformOrigin), el.offsetWidth]);
  assert.ok(Math.abs(origin[0] - origin[1]) <= 1);
  await page.keyboard.press('Escape');
  await submenu.waitFor({ state: 'detached' });

  for (const [name, state, selector, prop] of [
    ['modal', 'openModal', '.modal__container', 'scale'], ['drawer', 'openDrawer', '.drawer__dialog', 'translate'],
  ]) {
    const target = page.locator(selector);
    await page.getByRole('button', { name: `Open ${name}` }).click();
    await target.waitFor();
    await page.evaluate(async state => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      for (let i = 0; i < 4; i++) { window[state](false); await frame(); window[state](true); await frame(); }
    }, state);
    await page.waitForFunction(({ selector, prop }) => {
      const el = document.querySelector(selector);
      return el && /^(none|0px|1)$/.test(getComputedStyle(el)[prop]) && el.getAnimations().length === 0;
    }, { selector, prop });
    await page.keyboard.press('Escape');
    await target.waitFor({ state: 'detached' });
  }

  await page.getByRole('button', { name: 'Open confirm' }).click();
  const confirm = page.getByTestId('confirm-dialog');
  await confirm.waitFor();
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state: 'detached' });

  const previewTrigger = page.getByRole('button', { name: 'Open preview' });
  const triggerRect = await previewTrigger.boundingBox();
  const click = { x: 18, y: 12 };
  await previewTrigger.click({ position: click });
  const preview = page.getByTestId('image-preview-dialog');
  assert.equal(await preview.evaluate(el => el.getAnimations().some(animation => animation.effect.getTiming().duration === 540)), true);
  await preview.evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
  const originData = await preview.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, origin: getComputedStyle(el).transformOrigin.split(' ').map(parseFloat) };
  });
  assert.ok(Math.abs(originData.origin[0] - Math.min(originData.width, Math.max(0, triggerRect.x + click.x - originData.x))) <= 1);
  assert.ok(Math.abs(originData.origin[1] - Math.min(originData.height, Math.max(0, triggerRect.y + click.y - originData.y))) <= 1);
  await page.evaluate(async () => {
    window.openPreview(false);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.openPreview(true);
  });
  await page.waitForFunction(() => {
    const el = document.querySelector('.image-preview');
    return el && getComputedStyle(el).opacity === '1' && getComputedStyle(el).transform === 'none' && !el.getAnimations().length;
  });
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });

  await page.getByTestId('study-assistant-toggle').click();
  const subs = page.getByTestId('panel-slot-subs');
  const chat = page.getByTestId('panel-slot-chat');
  await subs.evaluate(async el => { await Promise.allSettled(el.getAnimations().map(animation => animation.finished)); });
  await page.getByTestId('panel-tab-chat').click();
  assert.equal(await subs.evaluate(el => el.inert && el.getAnimations().some(animation => animation.transitionProperty === 'display')), true);
  assert.equal(await chat.evaluate(el => !el.inert && el.getAnimations().some(animation => animation.transitionProperty === 'translate')), true);
  await page.getByTestId('panel-tab-subs').click();
  await page.waitForFunction(() => {
    const outgoing = document.querySelector('[data-testid="panel-slot-chat"]');
    const active = document.querySelector('[data-testid="panel-slot-subs"]');
    return getComputedStyle(outgoing).display === 'none' && getComputedStyle(active).opacity === '1';
  });
  await page.getByTestId('study-assistant-close').click();

  const accordion = page.getByTestId('response-process-toggle');
  const accordionPanel = page.locator('.reasoning-chain__content');
  await accordion.click();
  assert.equal(await accordionPanel.evaluate(el => el.getAnimations().some(animation => animation.transitionProperty === 'height' && animation.effect.getTiming().duration === 280)), true);
  await accordion.click();
  await accordion.click();
  await page.getByText('Reasoning fixture', { exact: true }).waitFor();

  await page.evaluate(() => window.appendCall());
  const toolRow = page.getByTestId('tool-trace-item').nth(1);
  assert.equal(await toolRow.evaluate(el => el.getAnimations().some(animation => animation.effect.getKeyframes().some(frame => frame.height === '0px'))), true);

  await page.evaluate(async () => {
    window.showRoute('Second route');
    await new Promise(resolve => requestAnimationFrame(resolve));
    window.showRoute('Third route');
  });
  await page.getByText('Third route').waitFor();
  await page.waitForFunction(() => document.querySelector('main').style.viewTransitionName === '');

  await page.getByRole('button', { name: 'Toggle loading' }).click();
  const entries = page.locator('.resource-tile');
  const delays = await entries.evaluateAll(els => els.map(el => parseFloat(getComputedStyle(el).animationDelay)));
  assert.deepEqual(delays, [0, .03, .06, .09, .12, .15, .18, .21, .21, .21]);
  await page.locator('.skel-reveal__skeleton').waitFor({ state: 'detached' });
  assert.equal(await entries.count(), 10);

  const [firstToast, secondToast] = await page.evaluate(() => [window.toast.info('First toast'), window.toast.info('Second toast')]);
  const first = page.locator('.toast').filter({ hasText: 'First toast' });
  const second = page.locator('.toast').filter({ hasText: 'Second toast' });
  await first.waitFor();
  assert.equal(await second.count(), 0);
  await page.evaluate(id => window.toast.close(id), firstToast);
  await second.waitFor();
  assert.equal(await first.count(), 0);
  await page.evaluate(id => window.toast.close(id), secondToast);
  await second.waitFor({ state: 'detached' });

  await page.evaluate(() => localStorage.setItem('wangke-motion-tuner', '1'));
  await page.reload();
  await page.getByRole('button', { name: 'Motion', exact: true }).click();
  await page.getByRole('slider', { name: 'Squash' }).press('ArrowLeft');
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--motion-menu-scale-y')), '0.85');
  await page.getByRole('button', { name: 'Reset' }).click();
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--motion-menu-scale-y').trim()), '0.86');
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await menu.waitFor();
  assert.deepEqual(await menu.evaluate(el => [getComputedStyle(el).translate, getComputedStyle(el).scale]), ['none', 'none']);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await previewTrigger.click({ position: click });
  assert.deepEqual(await preview.evaluate(el => [el.getAnimations().length, getComputedStyle(el).transform]), [0, 'none']);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('Motion: menus, flipped submenu, modal, drawer, preview, tabs, accordion, list insertion, staggered reveal, route, serial toasts, feedback, live tuning and reduced motion passed.');
} finally {
  await browser?.close();
  await vite.close();
}
