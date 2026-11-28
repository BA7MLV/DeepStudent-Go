import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { DatabaseStore } from '../apps/api/src/storage/database.ts';
import { fileOperationId } from '../apps/api/src/cloud/files.ts';
import { apiRoot, chunkBytes, createAccount, fixtureBytes, hash, openApi, source, tempUploadDir } from './lib/file-upload-fixture.mjs';

const directory = tempUploadDir();
let api = await openApi(directory);
const db = new Database(api.dbPath);
const epoch = randomUUID();
const a = createAccount(db, 'Upload Test A', epoch);
const b = createAccount(db, 'Upload Test B');
const id = randomUUID();
const url = `${apiRoot}/${id}`;
const metadata = source(fixtureBytes);
const write = (account = a, generation = epoch, contentType = 'application/json') => ({ cookie: account.cookie, 'x-wangke-data-epoch': generation, 'content-type': contentType });
const read = (account = a) => ({ cookie: account.cookie });
const create = (body = metadata, account = a, generation = epoch, target = url) => fetch(api.origin + target, { method: 'POST', headers: write(account, generation), body: JSON.stringify(body) });
const upload = (offset, bytes, account = a, generation = epoch, target = url) => fetch(`${api.origin}${target}?offset=${offset}`, {
  method: 'PATCH', headers: write(account, generation, 'application/octet-stream'), body: bytes,
});
const finalize = (target = url, account = a, generation = epoch) => fetch(api.origin + `${target}/finalize`, { method: 'POST', headers: { cookie: account.cookie, 'x-wangke-data-epoch': generation } });
const current = async (target = url) => (await fetch(api.origin + target, { headers: read() })).json();
const error = async (response, status, code) => {
  assert.equal(response.status, status, `${response.url}: ${response.status === status ? '' : await response.text()}`);
  assert.equal((await response.json()).error, code);
};
function openChunk(target, offset, length) {
  const request = http.request(`${api.origin}${target}?offset=${offset}`, { method: 'PATCH', headers: {
    ...write(a, epoch, 'application/octet-stream'), 'content-length': String(length),
  } });
  const response = new Promise(resolve => {
    request.on('error', () => resolve(0));
    request.on('response', result => { result.resume(); result.on('end', () => resolve(result.statusCode)); });
  });
  return { request, response };
}

try {
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version=40').get().count, 1);
  const before = db.pragma('data_version', { simple: true });
  const empty = await fetch(api.origin + apiRoot, { headers: read() });
  assert.equal(empty.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await empty.json(), { maxBytes: 4 * chunkBytes, sessions: [] });
  assert.equal(db.pragma('data_version', { simple: true }), before, 'lookup must not write');
  await error(await create({ ...metadata, sizeBytes: 4 * chunkBytes + 1 }), 413, 'file_too_large_or_invalid');
  const admitted = await create();
  assert.equal(admitted.status, 201);
  const row = await admitted.json();
  assert.equal(row.offset, 0);
  assert.deepEqual(await (await create()).json(), row);
  await error(await create({ ...metadata, fingerprint: 'f'.repeat(64) }), 409, 'upload_source_changed');
  await error(await fetch(api.origin + `${url}?owner=${a.owner}`, { headers: read(b) }), 401, 'file_account_changed');
  await error(await fetch(api.origin + url, { headers: read(b) }), 404, 'upload_session_not_found');
  await error(await upload(0, fixtureBytes.subarray(0, chunkBytes), b), 404, 'upload_session_not_found');
  await error(await finalize(url, b), 404, 'upload_session_not_found');
  assert.deepEqual((await (await fetch(api.origin + apiRoot, { headers: read(b) })).json()).sessions, []);
  await error(await upload(1, fixtureBytes.subarray(0, chunkBytes)), 409, 'upload_offset_changed');
  await error(await upload(0, fixtureBytes.subarray(0, chunkBytes - 1)), 413, 'invalid_upload_chunk');
  await error(await finalize(), 409, 'upload_incomplete');
  const first = fixtureBytes.subarray(0, chunkBytes);
  assert.equal((await (await upload(0, first)).json()).offset, chunkBytes);
  await error(await upload(0, first), 409, 'upload_offset_changed');
  const interrupted = openChunk(url, chunkBytes, chunkBytes);
  interrupted.request.write(fixtureBytes.subarray(chunkBytes, chunkBytes + 8192));
  await delay(150);
  interrupted.request.destroy();
  assert.equal(await interrupted.response, 0);
  assert.equal((await current()).offset, chunkBytes);
  const stage = path.join(api.filesDir, `.upload-session-${fileOperationId(a.owner, id, 'upload-session')}.part`);
  fs.appendFileSync(stage, 'synthetic crash suffix');
  await api.stop('SIGKILL');
  api = await openApi(directory, 0, true);
  assert.equal((await current()).offset, chunkBytes);
  assert.equal((await (await upload(chunkBytes, fixtureBytes.subarray(chunkBytes, 2 * chunkBytes))).json()).offset, 2 * chunkBytes);
  assert.equal(fs.statSync(stage).size, 2 * chunkBytes);
  assert.equal((await (await upload(2 * chunkBytes, fixtureBytes.subarray(2 * chunkBytes))).json()).offset, fixtureBytes.length);

  // Exercise recovery when inode publication succeeded but the SQLite transaction did not.
  const fileId = fileOperationId(a.owner, id, 'upload-session');
  const published = path.join(api.filesDir, `upload-session-${fileId}.bin`);
  fs.writeFileSync(published, 'unrelated live file');
  await error(await finalize(), 409, 'upload_publish_conflict');
  assert.equal(fs.readFileSync(published, 'utf8'), 'unrelated live file');
  fs.unlinkSync(published);
  fs.linkSync(stage, published);
  assert.equal((await fetch(`${api.origin}/api/v1/files/${fileId}`, { headers: read() })).status, 404);
  const finalized = await (await finalize()).json();
  assert.equal(finalized.fileId, fileId);
  assert.equal(finalized.status, 'completed');
  assert.deepEqual(await (await finalize()).json(), finalized);
  assert.deepEqual(await current(), finalized);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM files').get().count, 1);
  const full = await fetch(`${api.origin}/api/v1/files/${fileId}`, { headers: read() });
  assert.equal(full.headers.get('etag'), `"${hash(fixtureBytes).toString('hex')}"`);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), fixtureBytes);
  const range = await fetch(`${api.origin}/api/v1/files/${fileId}`, { headers: { ...read(), range: `bytes=${chunkBytes - 5}-${chunkBytes + 4}` } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), `bytes ${chunkBytes - 5}-${chunkBytes + 4}/${fixtureBytes.length}`);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), fixtureBytes.subarray(chunkBytes - 5, chunkBytes + 5));
  assert.equal((await fetch(`${api.origin}/api/v1/files/${fileId}`, { headers: { ...read(b), range: 'bytes=0-12' } })).status, 404);
  await fetch(`${api.origin}/api/v1/files/${fileId}`, { method: 'DELETE', headers: { ...read(), 'x-wangke-data-epoch': epoch } });
  assert.equal((await (await finalize()).json()).fileAvailable, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM files').get().count, 0, 'finalize retry must not recreate a deleted file');

  const expired = `${apiRoot}/${randomUUID()}`;
  const corrupt = `${apiRoot}/${randomUUID()}`;
  const stale = `${apiRoot}/${randomUUID()}`;
  const finalId = randomUUID();
  const staleFinalize = `${apiRoot}/${finalId}`;
  const small = fixtureBytes.subarray(0, 256);
  await create(source(small), a, epoch, expired);
  db.prepare('UPDATE file_upload_sessions SET expires_at=0 WHERE id=?').run(expired.split('/').pop());
  await error(await upload(0, small, a, epoch, expired), 410, 'upload_session_expired');
  await create(source(small), a, epoch, corrupt);
  await upload(0, Buffer.alloc(small.length, 0), a, epoch, corrupt);
  await error(await finalize(corrupt), 409, 'upload_source_changed');
  assert.equal((await create(source(small), a, epoch, staleFinalize)).status, 201);
  assert.equal((await upload(0, small, a, epoch, staleFinalize)).status, 200);
  const pause = await api.pauseFinalize(fileOperationId(a.owner, finalId, 'upload-session'));
  const pendingFinalize = finalize(staleFinalize);
  assert.equal((await pause.opened)[0], 'opened');
  await create(source(fixtureBytes), a, epoch, stale);
  const inflight = openChunk(stale, 0, chunkBytes);
  inflight.request.write(first.subarray(0, 16384));
  await delay(200);
  let locked = false;
  const probes = [];
  for (let i = 0; i < 30; i++) {
    const conflict = await upload(0, first, a, epoch, stale);
    const body = await conflict.json();
    probes.push(`${conflict.status}:${body.error ?? body.offset}`);
    if (conflict.status === 409 && body.error === 'upload_chunk_inflight') { locked = true; break; }
    await delay(10);
  }
  assert.ok(locked, `chunk must be in flight before the epoch changes: ${probes.join(', ')}`);
  const next = randomUUID();
  db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(next);
  inflight.request.end(first.subarray(16384));
  pause.release();
  assert.equal(await inflight.response, 409);
  await error(await pendingFinalize, 409, 'records_generation_changed');
  assert.equal((await current(staleFinalize)).status, 'stale');
  assert.equal((await current(stale)).offset, 0);
  assert.equal((await current(stale)).status, 'stale');
  await error(await finalize(corrupt, a, next), 409, 'records_generation_changed');
  await error(await finalize(url, a, epoch), 409, 'records_generation_changed');
  assert.equal((await current()).status, 'completed', 'old generation receipts are still readable');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM files').get().count, 0);

  const legacy = path.join(api.filesDir, '.upload-existing-legacy.tmp');
  fs.writeFileSync(legacy, 'legacy original');
  const fresh = `${apiRoot}/${randomUUID()}`;
  assert.equal((await create(source(small), a, next, fresh)).status, 201);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'legacy original');
  assert.equal((await current(expired)).status, 'stale');
  assert.equal(db.prepare('SELECT staging_cleaned FROM file_upload_sessions WHERE id=?').get(expired.split('/').pop()).staging_cleaned, 1);
  for (let i = 0; i < 4; i++) {
    assert.equal((await create(source(small), b, next, `${apiRoot}/${randomUUID()}`)).status, 201);
  }
  await error(await create(source(small), b, next, `${apiRoot}/${randomUUID()}`), 429, 'upload_session_limit');

  // A higher parallel schema watermark must not prevent creating the missing upload schema.
  const laterPath = `${api.dbPath}.later`;
  const later = new DatabaseStore(laterPath);
  later.db.exec('DROP TABLE file_upload_sessions; DELETE FROM schema_migrations WHERE version=40');
  later.db.prepare('INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(42,?)').run(new Date().toISOString());
  later.close();
  const reopened = new DatabaseStore(laterPath);
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version IN (40,42)').get().count, 2);
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS count FROM file_upload_sessions').get().count, 0);
  reopened.close();
  console.log('PASS: upload sessions real HTTP/SQLite; private reads are read-only; ownership; limits/expiry; interrupted body; SIGKILL restart and authoritative offset; conflicting/crash-staged publish; replay; exact bytes/Range; deletion; in-flight chunk/finalize epoch fence; migration order; legacy preservation');
} finally {
  db.close(); await api.stop(); fs.rmSync(directory, { recursive: true, force: true });
}
