import { assertPluginAvailable } from '../plugins/availability';
import { runCloudTask, submitCloudTask, waitCloudTask } from '../cloud/tasks';
import type { HandoutRow } from '../store/db';
import { isCloudBlob } from '../store/cloudBlob';
import { cloud } from '../cloud/state';
import type { HandoutSection } from '../handout/docx';
import type { Block } from '../handout/ir';
import { accountLifetime, type AccountLifetime } from '../client/account-lifecycle';
import { dataGeneration } from '../client/data-generation';
import { registerPageOriginals } from '../client/page-originals';
import { newTaskOperation } from '../client/task-command-lifetime';
import { assertNotReviewingExit } from '../client/exit-review';

export function blockToText(b: Block): string {
  switch (b.type) {
    case 'lead': case 'para': case 'note': case 'h2': return b.text;
    case 'list': return b.items.join('；');
    case 'table': return [b.caption, ...b.header].filter(Boolean).join(' ');
    case 'figure': return b.caption ? `配图：${b.caption}` : '配图';
  }
}
export async function rewriteBlockWithLLM(original: Block, instruction: string,
  ctx: { title: string; heading?: string; prev?: string; next?: string }): Promise<Block> {
  await assertPluginAvailable('material-tools');
  return runCloudTask('handoutEdit', crypto.randomUUID(), { original, instruction, ctx });
}

interface Baseline { sectionsJson: string; outlineJson: string; blob: { $file: string } }
interface EditSequence { chain: Promise<void>; baseline?: Baseline; blocked: boolean }
type EditSource = { target: string; block?: Block };
interface HandoutOriginal {
  epoch: string;
  original: HandoutRow;
  sections: HandoutSection[];
  summary: string;
  raw?: EditSource;
  status: 'waiting' | 'submitted' | 'notConfirmed';
  expected?: Baseline;
  operationId?: string;
  taskId?: string;
  error?: string;
}
const sequences = new WeakMap<AccountLifetime, WeakMap<HandoutRow, EditSequence>>();
const originals = new WeakMap<AccountLifetime, Map<string, HandoutOriginal>>();

function handoutOriginals(lifetime: AccountLifetime) {
  const existing = originals.get(lifetime);
  if (existing) return existing;
  const rows = new Map<string, HandoutOriginal>();
  originals.set(lifetime, rows);
  lifetime.own(() => { rows.clear(); originals.delete(lifetime); sequences.delete(lifetime); });
  registerPageOriginals(lifetime, () => [...rows].map(([key, input]) => ({
    kind: input.status === 'waiting' ? 'handoutQueuedSave' : 'handoutSave', key, input: { ...input },
  })));
  return rows;
}

/** Capture the editor's original row, never replace its CAS with a fresh DB read.
 * Each successful task receipt advances this sequence's baseline; a conflict
 * blocks subsequent saves and keeps the newest local draft for explicit review. */
export async function persistHandoutEdit(original: HandoutRow, sections: HandoutSection[], summary: string, raw?: EditSource): Promise<void> {
  const owner = cloud.userId, handoutId = original.id!;
  const lifetime = accountLifetime(owner), epoch = dataGeneration(lifetime);
  const guard = () => { lifetime.assertCurrent(); if (!cloud.enabled || owner !== cloud.userId) throw new Error('client_account_changed'); };
  guard();
  let map = sequences.get(lifetime);
  if (!map) { map = new WeakMap(); sequences.set(lifetime, map); }
  let sequence = map.get(original);
  if (!sequence) {
    sequence = { chain: Promise.resolve(), blocked: false };
    if (isCloudBlob(original.blob)) sequence.baseline = { sectionsJson: original.sectionsJson ?? '', outlineJson: original.outlineJson, blob: { $file: original.blob.$file } };
    map.set(original, sequence);
  }
  const st = sequence;
  const rows = handoutOriginals(lifetime), intent = crypto.randomUUID();
  const draft: HandoutOriginal = structuredClone({ epoch, original, sections, summary, raw, status: 'waiting' });
  rows.set(intent, draft);
  const run = st.chain.then(async () => {
    guard();
    assertNotReviewingExit(lifetime);
    if (st.blocked) throw new Error('handout_prior_save_not_confirmed');
    const expected = st.baseline;
    if (!expected) throw new Error('handout_server_baseline_required');
    draft.expected = expected;
    draft.operationId = newTaskOperation('direct');
    draft.status = 'submitted';
    const task = await submitCloudTask('handoutEdit', `handout:${handoutId}`,
      { action: 'persist', videoId: draft.original.videoId, handoutId, sections: draft.sections, summary: draft.summary, expected }, draft.operationId);
    guard();
    draft.taskId = task.id;
    const result = await waitCloudTask<{ handoutId: number; fileId: string; sectionsJson: string; outlineJson: string }>(task);
    guard();
    if (result?.handoutId !== handoutId || !result.fileId || typeof result.sectionsJson !== 'string' || typeof result.outlineJson !== 'string') throw new Error('protocol_handout_edit_result');
    st.baseline = { sectionsJson: result.sectionsJson, outlineJson: result.outlineJson, blob: { $file: result.fileId } };
    rows.delete(intent);
  });
  st.chain = run.catch(error => {
    st.blocked = true;
    if (lifetime.current()) {
      if (draft.operationId) draft.status = 'notConfirmed';
      draft.error = String(error);
    }
  });
  return run;
}
