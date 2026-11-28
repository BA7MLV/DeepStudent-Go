import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseStore } from '../../apps/api/src/storage/database.ts';
import { CloudRecords } from '../../apps/api/src/cloud/records.ts';

export async function withNativeExecutorFixture(name, run, { startRunner = false, fetch } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const secretFile = path.join(directory, 'config', 'bootstrap-secret');
  const dbPath = path.join(directory, 'db.sqlite'), filesDir = path.join(directory, 'files');
  Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, FILES_DIR: filesDir,
    BOOTSTRAP_SECRET_FILE: secretFile, CLOUD_WORKER_DISABLED: startRunner ? '0' : '1' });
  const { buildServer } = await import('../../apps/api/src/server.ts');
  const app = buildServer({ dbPath, fetch: fetch ?? (() => { throw new Error('unexpected_fixture_network'); }) });
  let store;
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const password = crypto.randomUUID();
    const initialized = await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize',
      headers: { 'x-bootstrap-secret': fs.readFileSync(secretFile, 'utf8').trim() }, payload: { adminPassword: password } });
    assert.equal(initialized.statusCode, 201);
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password } });
    assert.equal(login.statusCode, 200);
    const { user: { id: owner }, epoch } = login.json(), cookie = login.headers['set-cookie'].split(';')[0];
    assert.ok(epoch);
    const headers = { cookie, 'x-wangke-data-epoch': epoch };
    store = new DatabaseStore(dbPath, path.join(filesDir, 'system-files'));
    const records = new CloudRecords(store);
    const put = (table, key, after) => records.apply(owner, [{ table, key, after, before: records.get(owner, table, key), id: crypto.randomUUID() }]);
    return await run({ app, base, store, records, owner, epoch, cookie, headers, filesDir, directory, password, put });
  } finally {
    try { await app.close(); } finally { store?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  }
}

export async function eventually(read, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < end);
  throw new Error('native_fixture_timeout');
}

export function executorSnapshot(store, owner) {
  const rows = table => store.db.prepare(`SELECT * FROM ${table} WHERE owner_id=? ORDER BY rowid`).all(owner);
  return { tasks: rows('cloud_tasks'), records: rows('cloud_records'), permissions: rows('cloud_permissions'),
    receipts: rows('client_commands'), files: rows('files'), usage: rows('cloud_audit'),
    interactions: store.db.prepare('SELECT c.* FROM cloud_task_commands c JOIN cloud_tasks t ON t.id=c.task_id WHERE t.owner_id=? ORDER BY c.id').all(owner) };
}

export function retiredRpc(method, request) {
  return { type: 'client-request', rpcId: crypto.randomUUID(), method: `executorRuntime/${method}`, payload: { args: { request } } };
}
