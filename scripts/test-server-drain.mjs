import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'server-drain-'));
Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret'), CLOUD_WORKER_DISABLED: '1' });
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const app = buildServer();
let store;
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const secret = fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim();
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': secret }, payload: { adminPassword: 'drain-test-password' } })).statusCode, 201);
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password: 'drain-test-password' } });
  const cookie = login.headers['set-cookie'].split(';')[0];
  store = new DatabaseStore(path.join(directory, 'db/wangke.sqlite'));
  const owner = store.db.prepare('SELECT id FROM users').get().id;
  const task = crypto.randomUUID(), token = crypto.randomUUID(), at = new Date().toISOString();
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  store.db.prepare('INSERT INTO cloud_tasks(id,owner_id,nonce,kind,resource,input,status,created_at,updated_at,executor,worker_id,lease_expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(task, owner, task, 'modelOnce', task, '{}', 'running', at, at, 'browser', hash, new Date(Date.now()+60000).toISOString());
  const reportPath = '/api/executorRuntime/report';
  const legacyHeaders = { authorization: `Bearer ${token}`, cookie, 'content-type': 'application/json' };
  const report = () => fetch(`${origin}${reportPath}`, { method: 'POST', headers: legacyHeaders, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'executorRuntime/report', payload: { args: { request: { taskId: task, content: 'must not write' } } } }) });
  const snapshot = () => store.db.prepare('SELECT * FROM cloud_tasks WHERE id=?').get(task);
  const before = snapshot();
  const retired = await report();
  assert.equal(retired.status, 410, 'a legacy lease and account cookie cannot report');
  assert.equal((await retired.json()).error, 'executor_runtime_retired');
  assert.deepEqual(snapshot(), before);
  assert.equal((await fetch(`${origin}/api/v1/ready`)).status, 200);
  await assert.rejects(() => app.drainForRelease(-1), /invalid_drain_deadline/);
  const drain = app.drainForRelease(1000);
  assert.equal(app.drainForRelease(1000), drain, 'drain is one-way and idempotent');
  assert.equal((await fetch(`${origin}/api/v1/ready`)).status, 503);
  assert.equal((await fetch(`${origin}/api/v1/health`)).status, 200, 'liveness is distinct from readiness');
  for (const url of ['/api/v1/cloud/worker/claim', '/api/v1/threads', '/api/v1/auth/password/login']) {
    const result = await fetch(`${origin}${url}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(result.status, 503, url);
    assert.equal((await result.json()).error, 'api_draining');
  }
  assert.equal((await report()).status, 503, 'drain grants no retired worker exemption');
  assert.deepEqual(snapshot(), before);
  assert.equal(await drain, true);
  await app.close();
  console.log('Server drain: readiness, write/claim rejection, retired worker denial without row changes and idempotent close passed (not a consistent snapshot)');
} finally {
  await app.close(); store?.close(); fs.rmSync(directory, { recursive: true, force: true });
}
