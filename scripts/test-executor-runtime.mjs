import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { eventually, executorSnapshot, retiredRpc, withNativeExecutorFixture } from './lib/native-executor-fixture.mjs';

let calls = 0;
await withNativeExecutorFixture('native-executor-runtime', async ({ app, base, store, headers, owner, cookie }) => {
  const config = (await app.inject({ url: '/api/v1/cloud/config', headers })).json();
  const save = await app.inject({ method: 'PUT', url: '/api/v1/cloud/config', headers, payload: { ...config,
    providers: [{ id: 'fixture', name: 'Fixture', baseUrl: 'https://model.invalid/v1', protocol: 'openai-chat', apiKey: 'fixture', serves: ['chat'], catalogId: '' }],
    llmModel: { providerId: 'fixture', model: 'fixture' } } });
  assert.equal(save.statusCode, 200, save.body);
  const nonce = crypto.randomUUID();
  // Discard the submission response and recover using the original identity only.
  const response = await fetch(`${base}/api/v1/cloud/tasks`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ nonce, kind: 'modelOnce', resource: 'fixture:model', input: { providerId: 'fixture', model: 'fixture', options: { messages: [{ role: 'user', content: 'Fixture' }] } } }) });
  assert.equal(response.status, 201);
  await response.arrayBuffer();
  const task = await eventually(() => store.db.prepare("SELECT * FROM cloud_tasks WHERE owner_id=? AND nonce=? AND status NOT IN ('queued','running')").get(owner, nonce));
  assert.equal(task.status, 'completed', task.error);
  assert.equal(task.executor, 'node');
  assert.equal(JSON.parse(task.result).content, 'Native executor result');
  const before = executorSnapshot(store, owner);
  assert.deepEqual((await app.inject({ url: `/api/v1/cloud/original-receipts/${nonce}?kind=task`, headers: { cookie } })).json(), { status: 'confirmed' });
  for (const method of ['read', 'report', 'complete', 'admitBlob', 'resourceCommand']) {
    const result = await app.inject({ method: 'POST', url: `/api/executorRuntime/${method}`, headers, payload: retiredRpc(method, { taskId: task.id }) });
    assert.equal(result.statusCode, 410);
    assert.deepEqual(result.json(), { error: 'executor_runtime_retired' });
  }
  for (const route of ['/worker/claim', `/tasks/${task.id}/report`, `/tasks/${task.id}/records`, `/tasks/${task.id}/authorize`]) {
    const result = await app.inject({ method: 'POST', url: `/api/v1/cloud${route}`, headers, payload: {} });
    assert.equal(result.statusCode, 404, route);
  }
  const socket = new WebSocket(new URL('/api/remote.mux', base.replace(/^http/, 'ws')), ['wangke-executor'], { headers: { cookie }, handshakeTimeout: 5000 });
  try {
    const code = await new Promise((resolve, reject) => {
      socket.once('open', () => reject(new Error('retired executor mux opened')));
      socket.on('error', reject);
      socket.once('unexpected-response', (_, reply) => { reply.resume(); resolve(reply.statusCode); });
    });
    assert.equal(code, 403);
  } finally { socket.on('error', () => {}); socket.terminate(); }
  assert.deepEqual(executorSnapshot(store, owner), before, 'retired requests and receipt lookup change no persistent effects');
  assert.equal(calls, 1, 'recovery did not dispatch another native model call');
  console.log('PASS: native execution/original receipt on real SQLite; retired RPC, REST and mux have zero effects');
}, { startRunner: true, fetch: async url => {
  assert.equal(new URL(url).origin, 'https://model.invalid');
  calls++;
  return Response.json({ choices: [{ message: { role: 'assistant', content: 'Native executor result' }, finish_reason: 'stop' }] });
} });
