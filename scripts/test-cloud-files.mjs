import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { watch } from 'node:fs/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wangke-cloud-files-'));
Object.assign(process.env, { DATA_DIR: dir, FILES_DIR: path.join(dir, 'files'), BOOTSTRAP_SECRET_FILE: path.join(dir, 'config/bootstrap-secret'), NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1' });
delete process.env.MAX_FILE_BYTES;
const { buildServer } = await import('../apps/api/src/server.ts');
const { DatabaseStore } = await import('../apps/api/src/storage/database.ts');
const app = buildServer({ dbPath: path.join(dir, 'db.sqlite') });
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() }, payload: { adminPassword: 'streaming-test-password' } });
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password: 'streaming-test-password' } });
  const cookie = login.headers['set-cookie'].split(';')[0];
  const writeHeaders = { cookie, 'x-wangke-data-epoch': login.json().epoch, 'content-type': 'application/octet-stream' };
  const chunk = Buffer.alloc(1024 * 1024, 97);
  const upload = await fetch(`${origin}/api/v1/files`, { method: 'POST', duplex: 'half', headers: { ...writeHeaders, 'x-file-name': 'boundary.bin' }, body: Readable.from((function* () { for (let i = 0; i < 512; i++) yield chunk; })()) });
  assert.equal(upload.status, 201);
  const file = await upload.json();
  assert.equal(file.sizeBytes, 512 * 1024 * 1024);
  const ranged = await fetch(`${origin}/api/v1/files/${file.id}`, { headers: { cookie, range: 'bytes=-17' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes ${file.sizeBytes - 17}-${file.sizeBytes - 1}/${file.sizeBytes}`);
  assert.equal((await ranged.text()), 'a'.repeat(17));
  const badRange = await fetch(`${origin}/api/v1/files/${file.id}`, { headers: { cookie, range: `bytes=${file.sizeBytes}-` } });
  assert.equal(badRange.status, 416);
  const oversized = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...writeHeaders, 'content-length': String(file.sizeBytes + 1) }, payload: Buffer.alloc(1) });
  assert.equal(oversized.statusCode, 413);
  // Wait for staging to begin before changing the generation; changing it
  // before dispatch would test only the route's initial check, not publication.
  const signal = AbortSignal.timeout(10_000);
  const events = watch(process.env.FILES_DIR, { signal });
  const staged = (async () => { for await (const event of events) if (event.filename?.startsWith('.upload-')) return; })();
  const body = new PassThrough();
  const inFlight = fetch(`${origin}/api/v1/files`, { method: 'POST', duplex: 'half', headers: writeHeaders, body, signal });
  body.write('in flight');
  try {
    await staged;
    const store = new DatabaseStore(path.join(dir, 'db.sqlite'));
    try { assert.equal(store.db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run('stream-test-next-generation').changes, 1); }
    finally { store.close(); }
  } finally { body.end(' then finished'); }
  const rejected = await inFlight;
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { error: 'records_generation_changed' });
  const files = await (await fetch(`${origin}/api/v1/files`, { headers: { cookie } })).json();
  assert.deepEqual(files.files.map(row => row.id), [file.id]);
  assert.deepEqual(fs.readdirSync(process.env.FILES_DIR, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name), [`${file.id}.bin`], 'no rejected upload files remain; project workspace directories are independent');
  console.log('Cloud files: 512 MiB streaming, Range, oversized rejection, in-flight epoch fence, cleanup passed');
} finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
