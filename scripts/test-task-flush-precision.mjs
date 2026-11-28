/** Source-shape regression: task admission and session revision must keep the
 * precise push drains instead of regressing to a global flushCloud cycle.
 * This is a structural assertion, not a runtime execution. */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('task admission checks learning receipts without dispatching unrelated work or pulling the global projection', () => {
  const source = read('apps/web/src/cloud/tasks.ts');
  const admission = source.slice(source.indexOf('async function sendTaskCommand'), source.indexOf('export async function retryPendingTaskCommand'));
  assert.ok(admission.includes('await flushPreferences(true);'), 'admission may confirm preferences but cannot submit them');
  assert.ok(admission.includes('await drainLearning();'), 'admission may reconcile current-page learning receipts');
  const learning = read('apps/web/src/client/learning.ts');
  assert.match(learning, /export async function drainLearning[^\n]+\n\s+await processLearning\(entities\);/, 'reconciliation has no write authorization');
  assert.ok(!/\bflushCloud\(\)/.test(admission), 'admission must not run the global records cycle');
  const completion = source.slice(source.indexOf('export async function waitCloudTask'), source.indexOf('/** Progress cannot authorize an iframe:'));
  assert.ok(completion.includes('await verifyTaskScope(runtime, terminal, after, assertCurrent)'), 'completion keeps an explicit bounded fallback for missing/overflow receipts');
  assert.doesNotMatch(completion, /\b(?:flushCloud|cloudTransaction|bulkPut|refreshRecordScope)\b/, 'task completion never writes a disk projection');
  assert.ok(completion.includes('terminal.effects !== undefined') && completion.includes('verifyTaskEffects(terminal.effects, after, assertCurrent)'), 'exact receipt controls which keys are checked');
  assert.ok(completion.includes('admissionEpoch === after') && completion.includes('before !== after'), 'effects require generation evidence and a terminal read epoch barrier');
  assert.ok(completion.includes('admissionProofs.get(lifetime)'), 'effect verification trusts only the current lifetime');
  assert.doesNotMatch(source, /task-generation:/, 'legacy disk proofs must not be written or reused');
  assert.ok(completion.includes("runtime.read({ kind: 'session', sessionId })") && completion.includes('for (const table of scopes['), 'fallback reads a bounded session window or named course collections');
  assert.ok(completion.includes('task_scope_refresh_unavailable:'), 'unsupported fallback must fail visibly, not silently skip');
});

test('session revision in ChatPanel drains only that session entity', () => {
  const source = read('apps/web/src/components/chat/useSessionActions.ts');
  const revise = source.slice(source.indexOf('const updateMcpServerIds'), source.indexOf('const updateSkillIds'));
  assert.ok(revise.includes("drainLearning([`session:${activeId}`])"), 'session revision drains exactly its entity');
  assert.ok(!/\bflushCloud\(\)/.test(revise), 'session revision must not run the global records cycle');
});

test('model settings save pushes the preferences journal, not a global records cycle', () => {
  const source = read('apps/web/src/cloud/Models.tsx');
  const save = source.slice(source.indexOf('const saved = await cloudRequest<CloudConfig>'), source.indexOf('setSavedPreferences(JSON.stringify(cloudModelPreferences(draft)));'));
  assert.ok(save.includes('flushPreferences();'), 'model preferences flush through their own journal');
  assert.ok(!/\bflushCloud\(\)/.test(source), 'model settings must not run the global records cycle');
});

test('material readers consume the bounded snapshot, not the business mirror', () => {
  for (const file of ['apps/web/src/components/MdReader.tsx', 'apps/web/src/components/DocxReader.tsx', 'apps/web/src/components/HtmlReader.tsx']) {
    const source = read(file);
    assert.ok(source.includes('loadMaterialBlocksSnapshot('), `${file} must read via the bounded snapshot`);
    assert.ok(!/db\.materialBlocks/.test(source), `${file} must not query the business mirror directly`);
  }
  const chat = read('apps/web/src/components/chat/ChatSessionEffects.tsx');
  assert.ok(chat.includes("runtime.read({ kind: 'courseReadiness', videoId })"), 'QA readiness uses the server existence projection');
  assert.ok(chat.includes('materialBlocksSnapshotExist('), 'system material readiness uses the bounded existence check');
  assert.ok(!/db\.materialBlocks/.test(chat), 'chat must not query materialBlocks from the mirror directly');
});
