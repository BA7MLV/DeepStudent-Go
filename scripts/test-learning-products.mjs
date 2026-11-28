import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { executorSnapshot, retiredRpc, withNativeExecutorFixture } from './lib/native-executor-fixture.mjs';

// Native producer effects have their own suites: test-plugin-learning.mjs,
// test-server-media.mjs and test-server-question-extraction.mjs. These requests
// exercise the retired HTTP surface, not a replacement worker credential.
await withNativeExecutorFixture('retired-learning-products', async ({ app, store, owner, headers, put }) => {
  const courseId = 'producer-course', sessionId = 10;
  put('videos', courseId, { id: courseId, name: 'Producer fixture', coverState: 'pending' });
  put('chatSessions', sessionId, { id: sessionId, videoId: courseId, title: 'Producer fixture', createdAt: 1 });
  const cases = [
    ['transcribe', 'transcriptSegment', { id: 1, videoId: courseId, idx: 0, start: 0, end: 1, text: 'Fixture', status: 1 }],
    ['transcribe', 'subtitleTrack', { id: 2, videoId: courseId, lang: 'en', cues: [{ start: 0, end: 1, text: 'Fixture' }] }],
    ['material', 'materialBlock', { id: 3, materialId: courseId, idx: 0, text: 'Fixture', kind: 'body' }],
    ['handout', 'slideFrame', { id: 4, videoId: courseId, ts: 0 }],
    ['cover', 'courseCover', { videoId: courseId, w: 1, h: 1, ts: 0, source: 'auto', createdAt: 1 }],
    ['handout', 'handoutDocument', { id: 5, videoId: courseId, createdAt: 1, title: 'Fixture' }],
    ['handoutEdit', 'handoutDocument', { id: 6, videoId: courseId, createdAt: 1, title: 'Edited fixture' }],
    ['cards', 'candidateCard', { id: 7, videoId: courseId, q: 'Question', a: 'Answer', time: 0, status: 0, createdAt: 1 }],
    ['comments', 'courseComment', { id: 8, videoId: courseId, time: 0, author: 'AI', role: 'note', text: 'Fixture', createdAt: 1 }],
    ['danmaku', 'courseDanmaku', { id: 9, videoId: courseId, time: 0, text: 'Fixture' }],
    ['chat', 'conversationSession', { id: sessionId, videoId: courseId, title: 'Changed fixture', createdAt: 1 }],
    ['chat', 'conversationMessage', { id: 11, sessionId, videoId: courseId, role: 'assistant', content: 'Fixture', createdAt: 1 }],
    ['qa', 'conversationMessage', { id: 12, sessionId, videoId: courseId, role: 'assistant', content: 'Fixture', createdAt: 1 }],
    ['cover', 'courseDerivation', { coverState: 'done' }],
  ];
  const at = new Date().toISOString();
  for (const [kind, product, value] of cases) {
    const taskId = crypto.randomUUID();
    store.db.prepare("INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,executor,created_at,updated_at) VALUES(?,?,?,?,?,?,'running','browser',?,?)")
      .run(taskId, owner, taskId, kind, `course:${courseId}`, JSON.stringify({ videoId: courseId, sessionId }), at, at);
    const before = executorSnapshot(store, owner);
    const result = await app.inject({ method: 'POST', url: '/api/executorRuntime/commitArtifacts', headers,
      payload: retiredRpc('commitArtifacts', { taskId, operationId: crypto.randomUUID(), products: [{ kind: product, mutationId: crypto.randomUUID(), expected: null, courseId, value }] }) });
    assert.equal(result.statusCode, 410, `${kind}/${product}`);
    assert.deepEqual(executorSnapshot(store, owner), before, `${kind}/${product}: zero task, artifact, file or receipt effects`);
  }
  console.log(`PASS: ${cases.length} retired product requests have zero effects on real SQLite`);
});
