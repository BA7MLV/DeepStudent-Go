import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { awaitTaskAnswer, editCourseMarkdown } from '../apps/api/runtime/task-interactions.ts';
import { ProjectRepository } from '../apps/api/src/projects/repository.ts';
import { ResourceFiles } from '../apps/api/src/projects/resources.ts';
import { eventually, executorSnapshot, retiredRpc, withNativeExecutorFixture } from './lib/native-executor-fixture.mjs';

await withNativeExecutorFixture('native-executor-interactions', async ({ app, owner, store, headers, records, filesDir, cookie }) => {
  const id = crypto.randomUUID(), courseId = 'native-interaction-course', now = new Date().toISOString();
  store.db.prepare("INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,executor,created_at,updated_at) VALUES(?,?,?,'chat','session:42','{}','running','node',?,?)").run(id, owner, id, now, now);
  const resources = new ResourceFiles(new ProjectRepository(store, `${filesDir}/projects`), filesDir);
  resources.saveMarkdown(owner, { courseId, text: 'original body', expected: '', name: 'Native interaction', createOnly: true });
  const context = { owner, store, records, filesDir, task: { id }, signal: AbortSignal.timeout(15000),
    pluginService: { learningOptions: { resources } }, configuration: { taskPolicy: () => ({ read: 'allow', write: 'ask' }), audit() {} },
    checkActive() { this.signal.throwIfAborted(); } };
  const work = editCourseMarkdown(context, { path: `/courses/${courseId}/material`, edits: [{ old_string: 'original', new_string: 'approved' }] });
  void work.catch(() => {});
  const readFile = () => {
    const { fd } = resources.openCourse(owner, courseId);
    try { return fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  };
  const getPermission = () => store.db.prepare('SELECT * FROM cloud_permissions WHERE task_id=?').get(id);
  const permission = await Promise.race([eventually(getPermission), work.then(() => { throw new Error('edit finished without approval'); })]);
  const resolve = requestHeaders => app.inject({ method: 'POST', url: `/api/v1/cloud/permissions/${permission.id}/resolve`, headers: requestHeaders, payload: { approved: true } });
  const before = executorSnapshot(store, owner);
  for (const badHeaders of [{ cookie }, { ...headers, 'x-wangke-data-epoch': crypto.randomUUID() }]) {
    const result = await resolve(badHeaders);
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error, 'records_generation_changed');
  }
  for (const method of ['resetConversation', 'deliverInteraction', 'commitArtifacts', 'waitAuthorization']) {
    const result = await app.inject({ method: 'POST', url: `/api/executorRuntime/${method}`, headers, payload: retiredRpc(method, { taskId: id }) });
    assert.equal(result.statusCode, 410);
  }
  assert.deepEqual(executorSnapshot(store, owner), before);
  assert.equal(readFile(), 'original body');
  assert.equal((await resolve(headers)).statusCode, 200);
  await work;
  assert.equal(readFile(), 'approved body');
  assert.equal(getPermission().status, 'finished');
  assert.equal((await resolve(headers)).statusCode, 409);
  assert.ok(store.db.prepare("SELECT 1 FROM cloud_audit WHERE owner_id=? AND action='permission.resolved'").get(owner));
  const answer = awaitTaskAnswer(context, { question: 'Continue?', type: 'single', options: [{ id: 'keep', label: 'Keep' }, { id: 'stop', label: 'Stop' }] });
  void answer.catch(() => {});
  const nonce = crypto.randomUUID();
  const send = (requestHeaders, value = 'Keep') => app.inject({ method: 'POST', url: `/api/v1/cloud/tasks/${id}/commands`, headers: requestHeaders, payload: { nonce, action: 'answerAsk', value } });
  const beforeAnswer = executorSnapshot(store, owner);
  for (const badHeaders of [{ cookie }, { ...headers, 'x-wangke-data-epoch': crypto.randomUUID() }]) {
    const result = await send(badHeaders);
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error, 'records_generation_changed');
  }
  assert.deepEqual(executorSnapshot(store, owner), beforeAnswer);
  const [submitted, duplicate] = await Promise.all([send(headers), send(headers)]);
  assert.equal(submitted.statusCode, 200, submitted.body);
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  assert.deepEqual((await answer).answer.selectedIds, ['keep']);
  assert.equal((await send(headers, 'Stop')).statusCode, 409);
  assert.deepEqual(store.db.prepare('SELECT nonce,consumed FROM cloud_task_commands WHERE task_id=?').all(id), [{ nonce, consumed: 1 }]);
  console.log('PASS: native approval/file edit and answer use SQLite; stale, missing, and retired requests leave it unchanged');
});
