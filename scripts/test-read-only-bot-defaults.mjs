import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import Database from 'better-sqlite3';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'read-only-bot-defaults-'));
const secretFile = path.join(directory, 'config/bootstrap-secret');
const dbPath = path.join(directory, 'db.sqlite');
const filesDir = path.join(directory, 'files');
const password = crypto.randomUUID();
Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: directory, BOOTSTRAP_SECRET_FILE: secretFile,
  FILES_DIR: filesDir, CLOUD_WORKER_DISABLED: '1' });
const { buildServer } = await import('../apps/api/src/server.ts');
const start = () => buildServer({ dbPath, fetch: () => { throw new Error('unexpected_fixture_network'); } });
let app, db;
const call = async (method, url, status, headers = {}, payload) => {
  const response = await app.inject({ method, url: `/api/v1${url}`, headers, payload });
  assert.equal(response.statusCode, status, `${method} ${url}: ${response.body}`);
  return response;
};
const defaults = { enabled: 1, tokenBudget: 10000, intervalSeconds: 86400, nextAt: 0, cursor: null };
const job = () => db.prepare(`SELECT enabled,token_budget AS tokenBudget,interval_seconds AS intervalSeconds,next_at AS nextAt,cursor
  FROM bot_memory_jobs`).get();
const profile = () => db.prepare('SELECT * FROM agent_profiles').get();
const workspace = () => db.prepare('SELECT project_id FROM bot_workspaces').pluck().get();
const files = () => fs.readdirSync(filesDir, { recursive: true, withFileTypes: true }).map(entry => {
  const name = path.join(entry.parentPath, entry.name);
  return [path.relative(filesDir, name), entry.isFile() ? fs.readFileSync(name) : null];
}).sort(([a], [b]) => a.localeCompare(b));
const snapshot = () => ({ version: db.pragma('data_version', { simple: true }), files: files() });

async function checkReadOnly(headers, agents, memoryJob) {
  await app.ready();
  await setImmediate(); // Let the runner's deferred startup pass finish before taking the lock.
  const before = snapshot();
  // WAL readers work with another writer holding the lock. Even a no-op
  // INSERT OR IGNORE or another transient write would require that lock.
  db.exec('BEGIN IMMEDIATE');
  try {
    const profiles = await call('GET', '/agents', 200, headers);
    assert.deepEqual(profiles.json(), { agents });
    const manage = await call('GET', '/bot/manage', 200, headers);
    assert.deepEqual(manage.json().memoryJob, memoryJob);
  } finally {
    db.exec('ROLLBACK');
  }
  assert.deepEqual(snapshot(), before, 'reads must not change SQLite or workspace files');
}

try {
  app = start();
  db = new Database(dbPath);
  const uninitialized = snapshot();
  await call('POST', '/bootstrap/initialize', 403, {}, { adminPassword: password });
  assert.deepEqual(snapshot(), uninitialized, 'rejected bootstrap does not provision anything');
  await call('POST', '/bootstrap/initialize', 201, { 'x-bootstrap-secret': fs.readFileSync(secretFile, 'utf8').trim() }, { adminPassword: password });
  const first = profile(), firstWorkspace = workspace();
  assert.equal(first.name, 'DeepStudent Go', 'bootstrap provisions the profile before any read');
  assert.deepEqual(job(), defaults);
  assert.ok(fs.statSync(path.join(filesDir, 'projects', firstWorkspace)).isDirectory());
  assert.equal(db.prepare('SELECT role FROM project_agents WHERE project_id=? AND agent_id=?').pluck().get(firstWorkspace, first.id), 'manage');

  const login = await call('POST', '/auth/password/login', 200, {}, { password });
  const cookie = login.headers['set-cookie'].split(';')[0];
  const epoch = login.json().epoch;
  const current = { cookie, 'x-wangke-data-epoch': epoch };
  const stale = { cookie, 'x-wangke-data-epoch': crypto.randomUUID() };
  const agent = { id: first.id, name: first.name, avatar: null, role: first.role, enabled: true };
  await checkReadOnly({ cookie }, [agent], defaults);
  const epochValue = db.prepare("SELECT value FROM app_state WHERE key='records-epoch'").pluck();
  const readSessionWithWriter = async () => {
    db.exec('BEGIN IMMEDIATE');
    try { return (await call('GET', '/auth/session', 200, { cookie })).json(); }
    finally { db.exec('ROLLBACK'); }
  };
  assert.equal((await readSessionWithWriter()).epoch, epoch);
  db.prepare("DELETE FROM app_state WHERE key='records-epoch'").run();
  const withoutEpoch = await readSessionWithWriter();
  assert.equal(withoutEpoch.authenticated, true);
  assert.equal(Object.hasOwn(withoutEpoch, 'epoch'), false);
  assert.equal(epochValue.get(), undefined, 'identity probes must not provision a write epoch');
  db.prepare("INSERT INTO app_state(key,value) VALUES('records-epoch',?)").run(epoch);

  const legacy = { ...agent, name: 'Wangke Bot', role: 'Custom legacy role', avatar: '/legacy-avatar.png' };
  const nextAt = Date.now() + 86_400_000;
  const legacyJob = { enabled: 0, tokenBudget: 23456, intervalSeconds: 7200, nextAt, cursor: '42' };
  db.prepare('UPDATE agent_profiles SET name=?,role=?,avatar=?,system_prompt=? WHERE id=?').run(legacy.name, legacy.role, legacy.avatar, 'Keep these instructions.', legacy.id);
  db.prepare('UPDATE bot_memory_jobs SET enabled=0,token_budget=23456,interval_seconds=7200,next_at=?,cursor=?').run(nextAt, legacyJob.cursor);
  db.prepare('DELETE FROM project_agents WHERE project_id=? AND agent_id=?').run(firstWorkspace, legacy.id);
  const savedProfile = profile();
  const marker = path.join(filesDir, 'projects', firstWorkspace, 'legacy-note.txt');
  fs.writeFileSync(marker, 'retained on upgrade');
  await app.close();
  app = start();
  await checkReadOnly(stale, [legacy], legacyJob);
  const thread = (await call('POST', '/threads', 201, current, { mode: 'bot' })).json();
  assert.equal(thread.agentId, legacy.id, 'an implicit Bot thread reuses the legacy ID');
  assert.deepEqual(profile(), savedProfile);
  assert.equal(workspace(), firstWorkspace);
  assert.equal(db.prepare('SELECT role FROM project_agents WHERE project_id=? AND agent_id=?').get(firstWorkspace, legacy.id), undefined, 'a revoked legacy grant is not restored');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'retained on upgrade');
  await call('POST', '/bot/memory-job', 200, current, { enabled: false, tokenBudget: 30000 });
  assert.deepEqual(job(), { ...legacyJob, tokenBudget: 30000 }, 'updating settings preserves omitted settings, schedule and cursor');

  db.prepare('DELETE FROM threads WHERE id=?').run(thread.id);
  db.prepare('DELETE FROM agent_profiles').run();
  db.prepare('DELETE FROM bot_memory_jobs').run();
  db.prepare('DELETE FROM bot_workspaces').run();
  // Keep the old project as an ordinary project; it cannot grant a profile that does not exist.
  await checkReadOnly({ cookie }, [], defaults);
  await checkReadOnly(stale, [], defaults);
  const missing = snapshot();
  for (const headers of [{ cookie }, stale]) {
    assert.deepEqual((await call('POST', '/threads', 409, headers, { mode: 'bot' })).json(), { error: 'records_generation_changed' });
    assert.deepEqual((await call('POST', '/bot/memory-job', 409, headers, { enabled: true })).json(), { error: 'records_generation_changed' });
  }
  await call('POST', '/threads', 400, current, { mode: 'bot', defaultModel: {} });
  await call('POST', '/threads', 403, current, { mode: 'bot', projectId: firstWorkspace });
  await call('POST', '/bot/memory-job', 400, current, { enabled: false, intervalSeconds: 1 });
  assert.deepEqual(snapshot(), missing, 'rejected writes do not provision anything');

  const created = (await call('POST', '/threads', 201, current, { mode: 'bot' })).json();
  assert.equal(created.agentId, profile().id);
  assert.notEqual(workspace(), firstWorkspace, 'the ordinary legacy project is not taken over');
  await call('POST', '/bot/memory-job', 200, current, { enabled: false });
  assert.deepEqual(job(), { ...defaults, enabled: 0 });

  await app.close();
  db.prepare('DELETE FROM threads WHERE id=?').run(created.id);
  db.prepare('DELETE FROM agent_profiles').run();
  db.prepare('DELETE FROM bot_memory_jobs').run();
  const activeWorkspace = workspace();
  Object.assign(process.env, { API_RELEASE_ID: crypto.randomUUID(), API_RELEASE_TOKEN: crypto.randomBytes(32).toString('hex') });
  app = start();
  await call('GET', '/ready', 503);
  assert.equal(profile(), undefined, 'staged startup must not backfill agents');
  assert.equal(job(), undefined, 'staged startup must not backfill memory jobs');
  await app.close();
  delete process.env.API_RELEASE_ID;
  delete process.env.API_RELEASE_TOKEN;
  app = start();
  assert.equal(profile().name, 'DeepStudent Go', 'active startup backfills a pre-existing owner without a profile');
  assert.equal(workspace(), activeWorkspace, 'backfill reuses the existing workspace');
  assert.deepEqual(job(), defaults);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'retained on upgrade');
  console.log('PASS: Bot defaults bootstrap, read-only Bot and auth GETs under SQLite write lock, and current-generation writes');
} finally {
  try { await app?.close(); } finally { db?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
}
