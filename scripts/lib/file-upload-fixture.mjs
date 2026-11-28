import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
export const chunkBytes = 1024 * 1024;
export const apiRoot = '/api/v1/files/upload-sessions';
export const fixtureBytes = Buffer.from(Array.from({ length: chunkBytes * 2 + 17 }, (_, i) => (i * 17 + Math.floor(i / 256)) % 256));
export const hash = bytes => createHash('sha256').update(bytes).digest();
export const source = (bytes, name = 'upload-test.bin') => ({
  name, mimeType: 'application/octet-stream', sizeBytes: bytes.length,
  fingerprint: hash(Buffer.concat(Array.from({ length: Math.ceil(bytes.length / chunkBytes) }, (_, i) => hash(bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes))))).toString('hex'),
});

export function tempUploadDir() {
  const opencode = path.join(os.tmpdir(), 'opencode');
  return fs.mkdtempSync(path.join(fs.existsSync(opencode) ? opencode : os.tmpdir(), 'file-upload-'));
}

export async function openApi(directory, port = 0, pauseFinalize = false) {
  const dbPath = path.join(directory, 'db.sqlite');
  const filesDir = path.join(directory, 'files');
  const child = fork(self, ['serve', String(port)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {
    ...process.env, DATA_DIR: directory, DB_PATH: dbPath, FILES_DIR: filesDir, NODE_ENV: 'test', CLOUD_WORKER_DISABLED: '1',
    BOOTSTRAP_SECRET_FILE: path.join(directory, 'bootstrap-secret'), MAX_FILE_BYTES: String(4 * chunkBytes),
    TEST_UPLOAD_PAUSE_FINALIZE: pauseFinalize ? '1' : '',
  } });
  const [origin] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(30_000) }),
    once(child, 'exit').then(([code]) => { throw new Error(`Upload test API exited before listening: ${code}`); }),
  ]);
  return { origin, dbPath, filesDir, pauseFinalize: async id => {
    const wait = once(child, 'message', { signal: AbortSignal.timeout(5000) });
    child.send({ pause: id });
    const [armed] = await wait;
    if (armed !== 'armed') throw new Error('Could not arm finalization interruption');
    return { opened: once(child, 'message', { signal: AbortSignal.timeout(5000) }), release: () => child.send('release') };
  }, async stop(signal = 'SIGTERM') {
    const exited = once(child, 'exit'); child.kill(signal); await exited;
  } };
}

export function createAccount(db, name, epoch) {
  const owner = randomUUID();
  const token = randomUUID();
  if (epoch) assert.equal(db.prepare("UPDATE app_state SET value=? WHERE key='records-epoch'").run(epoch).changes, 1);
  db.prepare('INSERT INTO users(id,name,created_at) VALUES(?,?,?)').run(owner, name, new Date().toISOString());
  db.prepare('INSERT INTO sessions(id,user_id,token_hash,created_at,expires_at) VALUES(?,?,?,?,?)')
    .run(randomUUID(), owner, hash(token).toString('hex'), new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
  return { owner, cookie: `wangke_session=${token}` };
}

if (process.argv[1] === self && process.argv[2] === 'serve') {
  if (process.env.TEST_UPLOAD_PAUSE_FINALIZE === '1') {
    let pause;
    process.on('message', message => {
      if (message && typeof message.pause === 'string') { pause = message.pause; process.send('armed'); }
    });
    const open = fs.promises.open;
    fs.promises.open = async (...args) => {
      const handle = await open(...args);
      if (pause && typeof args[0] === 'string' && path.basename(args[0]) === `.upload-session-${pause}.part`) {
        pause = undefined;
        const released = once(process, 'message', { signal: AbortSignal.timeout(5000) });
        process.send('opened');
        await released;
      }
      return handle;
    };
  }
  const { buildServer } = await import('../../apps/api/src/server.ts');
  const app = buildServer({ dbPath: process.env.DB_PATH });
  process.send(await app.listen({ host: '127.0.0.1', port: Number(process.argv[3]) }));
  process.once('SIGTERM', async () => { await app.close(); process.disconnect(); });
}
