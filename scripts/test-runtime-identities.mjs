import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { fixtureRemote } from './fixture-remote.mjs';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-identities-'));
Object.assign(process.env, { NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1', DATA_DIR: directory, FILES_DIR: path.join(directory, 'files'), BOOTSTRAP_SECRET_FILE: path.join(directory, 'secret') });
const { buildServer } = await import('../apps/api/src/server.ts');
const app = buildServer({ dbPath: path.join(directory, 'db.sqlite'), fetch: async () => { throw new Error('external requests forbidden'); } });
let remote;
const control = new AbortController();
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, payload: { adminPassword: 'identity-test-password' } })).statusCode, 201);
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/token', payload: { password: 'identity-test-password', deviceName: 'isolated-test' } });
  assert.equal(login.statusCode, 201);
  const { token, epoch } = login.json();
  const authorization = `Bearer ${token}`;
  remote = await fixtureRemote(origin, { authorization });
  assert.equal((await remote.client.read({ kind: 'catalog' })).ok, true, 'account Bearer is not a Worker');
  assert.equal(remote.executor, undefined, 'generated account client no longer exposes an executor domain');
  const created = await app.inject({ method: 'POST', url: '/api/v1/threads', headers: { authorization, 'x-wangke-data-epoch': epoch }, payload: { mode: 'bot', title: 'Bearer journal' } });
  assert.equal(created.statusCode, 201);
  const stream = remote.client.watchBot(created.json().id, 0, control.signal)[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, 'ready', 'account Bearer admitted on real WS');
  const rpc = async (bearer, namespace = 'clientRuntime') => app.inject({ method: 'POST', url: `/api/${namespace}/read`, headers: { authorization: `Bearer ${bearer}` }, payload: { type: 'client-request', rpcId: crypto.randomUUID(), method: `${namespace}/read`, payload: { args: namespace === 'clientRuntime' ? { request: { kind: 'catalog' } } : { taskId: 'not-a-task' } } } });
  assert.equal((await rpc('invalid')).statusCode, 401);
  const retiredCredential = crypto.randomUUID();
  assert.equal((await rpc(retiredCredential)).statusCode, 401, 'an unrecognized executor credential is not an account');
  const upgrade = (bearer, protocols) => new Promise((resolve, reject) => {
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/api/remote.mux`, protocols, { headers: { origin, authorization: `Bearer ${bearer}` } });
    socket.once('open', () => { socket.close(); reject(new Error('Retired credential or protocol acquired account WS')); });
    socket.once('error', reject);
    socket.once('unexpected-response', (_req, response) => { response.resume(); socket.removeAllListeners('error'); socket.on('error', () => {}); socket.terminate(); resolve(response.statusCode); });
  });
  assert.equal(await upgrade(retiredCredential, []), 401);
  assert.equal(await upgrade(token, ['wangke-executor-v1']), 403, 'even an account token cannot use the retired negotiation');
  for (const bearer of [token, retiredCredential]) {
    const retired = await rpc(bearer, 'executorRuntime');
    assert.equal(retired.statusCode, 410);
    assert.equal(retired.json().error, 'executor_runtime_retired');
  }
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { authorization } })).statusCode, 200);
  assert.equal((await rpc(token)).statusCode, 401, 'revoked account token rejected');
  const timer = setTimeout(() => control.abort(), 5000);
  try { await assert.rejects(stream.next(), 'revocation terminates existing account WS'); } finally { clearTimeout(timer); }
  fs.writeFileSync(path.join(directory, 'evidence.json'), JSON.stringify({ pass: true, checks: ['real account token HTTP+WS', 'invalid token', 'revoked token', 'revoked live WS', 'retired executor HTTP 410', 'retired executor protocol WS 403'] }, null, 2));
  console.log(`PASS real token-class identity matrix (${directory})`);
} finally { control.abort(); await remote?.close(); await app.close(); }
