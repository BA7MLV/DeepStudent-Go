import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import 'fake-indexeddb/auto';
import { normalizeUiLanguage, resolveLocale } from '../apps/web/src/i18n/locale.ts';

const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
};
globalThis.window = Object.assign(new EventTarget(), { localStorage: globalThis.localStorage });
const originalSettings = JSON.stringify({ version: 5, state: { uiLanguage: 'en-US', theme: 'dark' } });
storage.set('wangke-settings', originalSettings);
const { useSettings, migrateSettings, getSettings } = await import('../apps/web/src/store/settings.ts');
const { pickSyncSettings } = await import('../apps/web/src/sync/units.ts');
const initial = getSettings();

test('new installs follow system; supported languages are resolved in preference order', () => {
  assert.equal(initial.uiLanguage, 'auto');
  assert.equal(resolveLocale('auto', ['fr-FR', 'en-GB', 'zh-CN']), 'en-US');
  assert.equal(resolveLocale('auto', ['zh-Hant', 'en-US']), 'zh-CN');
  assert.equal(resolveLocale('auto', ['fr-FR']), 'zh-CN');
  assert.equal(resolveLocale('auto', []), 'zh-CN');
  assert.equal(resolveLocale('zh-CN', ['en-US']), 'zh-CN');
  assert.equal(resolveLocale('en-US', ['zh-CN']), 'en-US');
});

test('invalid preferences fall back safely', () => {
  for (const value of [null, undefined, '', 'fr-FR', {}, 42, 'en-us']) assert.equal(normalizeUiLanguage(value), 'zh-CN');
  assert.equal(normalizeUiLanguage(undefined, 'auto'), 'auto');
  for (const value of ['auto', 'zh-CN', 'en-US']) assert.equal(normalizeUiLanguage(value), value);
});

test('legacy and modern settings without a language preserve Chinese and credentials', () => {
  const { uiLanguage, ...old } = initial;
  for (const version of [2, 3, 4]) {
    const migrated = migrateSettings({ ...old, providers: [{ ...old.providers[0], apiKey: 'keep-me' }] }, version);
    assert.equal(migrated.uiLanguage, 'zh-CN');
    assert.equal(migrated.providers[0].apiKey, 'keep-me');
  }
  const legacy = migrateSettings({ apiKey: 'legacy-key' }, 1);
  assert.equal(legacy.uiLanguage, 'zh-CN');
  assert.equal(legacy.providers[0].apiKey, 'legacy-key');
  assert.equal(migrateSettings({ ...old, uiLanguage: 'en-US' }, 4).uiLanguage, 'en-US');
  assert.equal(migrateSettings({ ...old, uiLanguage: 'bogus' }, 5).uiLanguage, 'zh-CN');
});

test('account language ignores old device settings and memory edits leave them intact', () => {
  assert.equal(initial.theme, 'auto');
  useSettings.getState().update({ uiLanguage: 'en-US' });
  assert.equal(getSettings().uiLanguage, 'en-US');
  assert.equal(storage.get('wangke-settings'), originalSettings);
  useSettings.getState().update({ uiLanguage: 'bogus' });
  assert.equal(getSettings().uiLanguage, 'zh-CN');
  useSettings.getState().update({ uiLanguage: 'auto' });
  assert.equal(pickSyncSettings(getSettings()).uiLanguage, 'auto', 'sync preference, not device-resolved locale');
});

test('fallback locale is bundled; the other locale translates after its on-demand chunk loads', async () => {
  globalThis.document = { documentElement: { lang: '', dir: '' }, title: '' };
  const { default: i18n, applyLocale } = await import('../apps/web/src/i18n/index.ts');
  assert.equal(i18n.isInitialized, true);
  assert.equal(i18n.t('settings'), '设置');
  await applyLocale('en-US');
  assert.equal(i18n.t('settings'), 'Settings');
  assert.equal(i18n.t('appearance.fontScale', { ns: 'settings' }), 'Text size');
  await applyLocale('zh-CN');
  assert.equal(i18n.t('appearance.fontScale', { ns: 'settings' }), '字号');
  await Promise.all([applyLocale('en-US'), applyLocale('zh-CN')]);
  assert.equal(i18n.language, 'zh-CN');
  assert.equal(document.documentElement.lang, 'zh-CN');
  delete globalThis.document;
});

test('store + system-language sync updates HTML and title, with explicit preferences taking priority', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages: ['en-GB'], language: 'en-GB' } });
  globalThis.document = { documentElement: { lang: '', dir: '' }, title: '' };
  const { startLocaleSync } = await import('../apps/web/src/i18n/settings.ts');
  useSettings.getState().update({ uiLanguage: 'auto' });
  const stop = startLocaleSync();
  try {
    assert.equal(document.documentElement.lang, 'en-US');
    assert.equal(document.documentElement.dir, 'ltr');
    // en-US 文案在动态 chunk 里,标题在 chunk 到达后才写入。
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(document.title, 'DeepStudent Go');
    navigator.languages = ['zh-CN'];
    window.dispatchEvent(new Event('languagechange'));
    assert.equal(document.documentElement.lang, 'zh-CN');
    useSettings.getState().update({ uiLanguage: 'en-US' });
    window.dispatchEvent(new Event('languagechange'));
    assert.equal(document.documentElement.lang, 'en-US');
    assert.equal(getSettings().asrModel.model, initial.asrModel.model);
    assert.equal(getSettings().llmModel.model, initial.llmModel.model);
  } finally {
    stop();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
    delete globalThis.document;
  }
});

// Authenticated projection, saves and legacy disk isolation are exercised
// against the real server in e2e-account-lifecycle.mjs.
after(() => useSettings.setState(initial));
