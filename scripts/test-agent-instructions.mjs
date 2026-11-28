import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { createServer } from 'vite';

const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
};
const server = await createServer({ root: new URL('../apps/web', import.meta.url).pathname, server: { middlewareMode: true }, appType: 'custom' });
globalThis.window = Object.assign(new EventTarget(), { localStorage: globalThis.localStorage });
try {
  const { normalizeAgentInstructions, withAgentInstructions } = await server.ssrLoadModule('/src/harness/agentInstructions.ts');
  const { PROMPTS, RUNTIME_CAPABILITY_RULE } = await server.ssrLoadModule('/src/harness/prompts.ts');
  const { useSettings, getSettings, migrateSettings } = await server.ssrLoadModule('/src/store/settings.ts');
  const { pickSyncSettings } = await server.ssrLoadModule('/src/sync/units.ts');
  const { AGENT_INSTRUCTIONS_FILE_ID, getSystemMaterial } = await server.ssrLoadModule('/src/materials/systemFiles.ts');
  const { getSystemMaterialFile } = await server.ssrLoadModule('/src/materials/systemFiles.ts');
  const instructions = '# 回答偏好\n- Please answer in English.\n- 先举例，再推导。';

  assert.equal(getSettings().agentInstructions, '');
  for (const invalid of [null, undefined, 4, {}, []]) {
    assert.equal(normalizeAgentInstructions(invalid), '');
    assert.equal(withAgentInstructions('base', invalid), 'base');
  }
  assert.equal(withAgentInstructions('base', ' \n\t'), 'base');
  assert.equal(normalizeAgentInstructions(instructions), instructions);
  console.log('OK: empty and invalid instructions retain defaults; Markdown is preserved');

  const builders = [
    text => PROMPTS.qaSystem('测试视频', '技能清单', true, 1, 1, text),
    text => PROMPTS.qaSystemMaterial('测试 PDF', 'page', '技能清单', 1, 1, false, text),
    text => PROMPTS.qaSystemMaterial('测试 Markdown', 'para', '技能清单', 0, 0, true, text),
  ];
  for (const build of builders) {
    const base = build();
    const custom = build(instructions);
    assert.equal(build(' \n'), base);
    assert.ok(custom.startsWith(base));
    assert.ok(custom.endsWith(instructions));
    assert.equal(custom.split(instructions).length, 2, 'instructions injected once');
    assert.ok(custom.includes(RUNTIME_CAPABILITY_RULE));
    assert.match(custom, /本轮用户的明确要求优先/);
    assert.match(custom, /回答语言、语气、详略和讲解方式优先/);
  }
  console.log('OK: video, PDF and Markdown prompts include preferences without replacing contracts');

  const initial = getSettings();
  for (const version of [0, 1, 2, 4, 5]) {
    assert.equal(migrateSettings({ ...initial, agentInstructions: undefined }, version).agentInstructions, '');
    assert.equal(migrateSettings({ ...initial, agentInstructions: instructions }, version).agentInstructions, instructions);
    assert.equal(migrateSettings({ apiKey: 'keep', agentInstructions: instructions }, version).agentInstructions, instructions);
  }
  useSettings.getState().update({ agentInstructions: instructions });
  assert.equal(getSettings().agentInstructions, instructions);
  assert.equal(storage.has('wangke-settings'), false);
  assert.equal(pickSyncSettings(getSettings()).agentInstructions, instructions);
  useSettings.getState().update({ agentInstructions: { invalid: true } });
  assert.equal(getSettings().agentInstructions, '');
  console.log('OK: migration, in-memory validation and account sync fields');

  // Already-open conversations rebuild their prompt with the latest settings each send.
  useSettings.getState().update({ agentInstructions: instructions });
  assert.ok(builders[0](getSettings().agentInstructions).endsWith(instructions));
  useSettings.getState().update({ agentInstructions: '' });
  assert.equal(builders[0](getSettings().agentInstructions), builders[0]());
  console.log('OK: resetting preferences returns to the unchanged built-in prompt');

  // Real saves, tool edits, and CAS run against SQLite in test-system-files,
  // test-node-chat-edit-e2e and e2e-system-files; no browser tool executor.
  assert.equal(getSystemMaterial(AGENT_INSTRUCTIONS_FILE_ID).materialFormat, 'md');
  assert.equal(await getSystemMaterialFile(AGENT_INSTRUCTIONS_FILE_ID).text(), '');
  useSettings.getState().update({ agentInstructions: instructions });
  assert.equal(await getSystemMaterialFile(AGENT_INSTRUCTIONS_FILE_ID).text(), instructions);
  assert.equal(storage.has('wangke-settings'), false);
  console.log('OK: the virtual Markdown view uses the in-memory account value');
} finally {
  await server.close();
}
