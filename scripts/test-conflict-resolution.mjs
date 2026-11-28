import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import { useCloudDatabase, db } from '../apps/web/src/store/db.ts';
import { cloud } from '../apps/web/src/cloud/state.ts';
import { queueLearning, readActiveLearningCommands, resolveLearningCommand } from '../apps/web/src/client/learning.ts';
import { accountLifetime, invalidateAccountLifetime } from '../apps/web/src/client/account-lifecycle.ts';
import { pinDataGeneration } from '../apps/web/src/client/data-generation.ts';
import { beginExitReview } from '../apps/web/src/client/exit-review.ts';
import { readPageOriginals } from '../apps/web/src/client/page-originals.ts';

test('learning recovery only acts on current-page originals and never edits history', async t => {
  const owner = crypto.randomUUID();
  cloud.enabled = true; cloud.userId = owner;
  useCloudDatabase(owner);
  const lifetime = accountLifetime(owner);
  pinDataGeneration(lifetime, 'conflict-fixture-epoch');
  t.after(async () => { invalidateAccountLifetime(); cloud.enabled = false; cloud.userId = ''; await db.delete(); });

  const row = { operationId: 'op-conflict', request: { operationId: 'op-conflict', edits: [] }, entities: ['message:1'],
    state: 'conflict', createdAt: Date.now(), error: 'client/record-conflict' };
  await db.table('_learningCommands').add(row);
  await db.table('_learningCommands').add({ ...row, sequence: undefined, operationId: 'op-other', entities: ['session:2'], state: 'uncertain' });

  const history = await db.table('_learningCommands').toArray();
  for (const action of ['retry', 'discard']) await assert.rejects(resolveLearningCommand(lifetime, 'op-conflict', action), /learning_original_requires_recovery/);
  const edits = [{ kind: 'studyTime', date: '2026-11-10', seconds: 7, updatedAt: 1, mutationId: 'study-original-mutation' }];
  await assert.rejects(queueLearning(edits, ['study:all'], 'op-conflict'), /learning_original_requires_recovery/);
  const id = await queueLearning(edits, ['study:all']);
  edits[0].seconds = 99;
  const release = beginExitReview(lifetime);
  await assert.rejects(resolveLearningCommand(lifetime, id, 'retry'), /client_exit_review_open/);
  assert.equal(readPageOriginals(lifetime)[0].input.request.edits[0].seconds, 7);
  release();
  await resolveLearningCommand(lifetime, id, 'discard');
  await assert.rejects(queueLearning(edits, ['study:all'], id), /learning_original_discarded/);
  assert.deepEqual(readActiveLearningCommands(lifetime), []);
  assert.deepEqual(await db.table('_learningCommands').toArray(), history);
  assert.equal(await db.table('_cloudMeta').get(`learning-discarded:${id}`), undefined);
});
