import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isUploadId, parseUploadSource, uploadChunkBytes, uploadSizeLimit, type FileUploadSession } from '@wangke/contracts/file-upload-sessions';
import { fileOperationId } from '../cloud/files.js';
import { safeFileName } from '../cloud/file-names.js';
import type { DatabaseStore } from '../storage/database.js';

type Deps = {
  store: DatabaseStore;
  filesDir: string;
  maxFileBytes: number;
  requireAuth(request: FastifyRequest, reply: FastifyReply): { id: string } | null;
  session(request: FastifyRequest): { id: string } | null;
  checkOrigin(request: FastifyRequest, reply: FastifyReply): boolean;
  bad(reply: FastifyReply, status: number, error: string): FastifyReply;
};
type UploadRow = {
  id: string; owner_id: string; file_id: string; epoch: string; name: string; mime_type: string;
  size_bytes: number; fingerprint: string; byte_offset: number; expires_at: number; finalized: number; file_available: number;
};
type Query = { owner?: string; offset?: string };
type UploadRoute = { Params: { id: string }; Querystring: Query };
class UploadError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const fail = (status: number, message: string): never => { throw new UploadError(status, message); };
const base = '/api/v1/files/upload-sessions';
const expiryMs = 48 * 60 * 60 * 1000;
const storageName = (id: string) => `upload-session-${id}.bin`;
const stagingName = (id: string) => `.upload-session-${id}.part`;
const safeOpen = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

export function registerFileUploadSessions(app: FastifyInstance, deps: Deps) {
  const { store, filesDir, requireAuth, session, checkOrigin, bad } = deps;
  const maxBytes = Math.min(uploadSizeLimit, deps.maxFileBytes);
  // Auth/bootstrap own epoch initialization; a receipt lookup never writes.
  const currentEpoch = () => (store.statement("SELECT value FROM app_state WHERE key='records-epoch'").get() as { value: string } | undefined)?.value;
  const select = `SELECT s.*, EXISTS(SELECT 1 FROM files f WHERE f.id=s.file_id AND f.owner_id=s.owner_id) AS file_available FROM file_upload_sessions s`;
  const find = (owner: string, id: string) => store.statement(`${select} WHERE s.owner_id=? AND s.id=?`).get(owner, id) as UploadRow | undefined;
  const get = (owner: string, id: string) => isUploadId(id) && find(owner, id) || fail(404, 'upload_session_not_found');
  const dto = (row: UploadRow, epoch = currentEpoch()): FileUploadSession => ({
    id: row.id, epoch: row.epoch, name: row.name, mimeType: row.mime_type, sizeBytes: row.size_bytes,
    fingerprint: row.fingerprint, offset: row.byte_offset, expiresAt: new Date(row.expires_at).toISOString(),
    status: row.finalized ? 'completed' : row.epoch !== epoch ? 'stale' : row.expires_at <= Date.now() ? 'expired' : 'open',
    fileId: row.finalized ? row.file_id : null, fileAvailable: !!row.finalized && !!row.file_available,
  });
  const scoped = { onRequest: async (_request: FastifyRequest, reply: FastifyReply) => { reply.header('cache-control', 'private, no-store'); } };
  const errors = { ...scoped, errorHandler(error: Error, request: FastifyRequest, reply: FastifyReply) {
    if (error instanceof UploadError) return bad(reply, error.status, error.message);
    if ('statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return bad(reply, error.statusCode, 'invalid_upload_request');
    }
    request.log.error({ err: error }, 'File upload session failed');
    return bad(reply, 500, 'upload_session_unavailable');
  } };

  function authorize(request: FastifyRequest<{ Querystring: Query }>, reply: FastifyReply, write = false) {
    if (write && !checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply);
    if (!user) return;
    // In a stale tab the browser may already carry a new account's cookie.
    if (request.query.owner !== undefined && request.query.owner !== user.id) fail(401, 'file_account_changed');
    return user.id;
  }
  function fence(request: FastifyRequest, reply: FastifyReply, owner: string) {
    const epoch = request.headers['x-wangke-data-epoch'];
    const check = () => {
      if (reply.raw.destroyed || session(request)?.id !== owner) fail(401, 'file_account_changed');
      if (typeof epoch !== 'string' || epoch !== currentEpoch()) fail(409, 'records_generation_changed');
    };
    check();
    if (typeof epoch !== 'string') return fail(409, 'records_generation_changed');
    return { epoch, check };
  }
  function checkOpen(row: UploadRow, epoch: string) {
    if (row.epoch !== epoch) fail(409, 'records_generation_changed');
    if (row.finalized) fail(409, 'upload_already_completed');
    if (row.expires_at <= Date.now()) fail(410, 'upload_session_expired');
    if (row.size_bytes > maxBytes) fail(413, 'file_too_large_or_invalid');
  }
  function commit<T>(action: () => T): T {
    // Do not acknowledge an offset just because it reached a non-synced WAL.
    // Restore the app's regular SQLite mode; no asynchronous work runs here.
    const sync = store.db.pragma('synchronous', { simple: true });
    if (sync !== 2 && sync !== 3) store.db.pragma('synchronous = FULL');
    try { return store.db.transaction(action).immediate(); }
    finally { if (sync === 0 || sync === 1) store.db.pragma(`synchronous = ${sync}`); }
  }
  function syncDirectory() {
    const fd = fs.openSync(filesDir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function cleanup(row: Pick<UploadRow, 'file_id' | 'finalized'>) {
    if (!isUploadId(row.file_id)) fail(500, 'upload_session_unavailable');
    const staged = path.join(filesDir, stagingName(row.file_id));
    const published = path.join(filesDir, storageName(row.file_id));
    // An interrupted publish can leave a hard link with no file record. Never
    // touch a published file or a file outside this dedicated namespace.
    if (!row.finalized && !store.statement('SELECT 1 FROM files WHERE storage_name=?').get(storageName(row.file_id))) {
      const original = fs.lstatSync(staged, { throwIfNoEntry: false });
      const link = fs.lstatSync(published, { throwIfNoEntry: false });
      if (original?.isFile() && link?.isFile() && original.dev === link.dev && original.ino === link.ino) fs.unlinkSync(published);
    }
    fs.rmSync(staged, { force: true });
    syncDirectory();
    store.statement('UPDATE file_upload_sessions SET staging_cleaned=1 WHERE file_id=?').run(row.file_id);
  }
  function sweep() {
    const rows = store.statement('SELECT file_id,finalized FROM file_upload_sessions WHERE staging_cleaned=0 AND (expires_at<=? OR finalized=1) LIMIT 32').all(Date.now()) as Pick<UploadRow, 'file_id' | 'finalized'>[];
    for (const row of rows) cleanup(row);
  }

  app.get<{ Querystring: Query }>(base, errors, async (request, reply) => {
    const owner = authorize(request, reply); if (!owner) return;
    const epoch = currentEpoch() ?? '';
    const rows = store.statement(`${select} WHERE s.owner_id=? ORDER BY (s.finalized=0 AND s.epoch=? AND s.expires_at>?) DESC,s.expires_at DESC,s.id DESC LIMIT 24`)
      .all(owner, epoch, Date.now()) as UploadRow[];
    return { maxBytes, sessions: rows.map(row => dto(row, epoch)) };
  });
  app.get<UploadRoute>(`${base}/:id`, errors, async (request, reply) => {
    const owner = authorize(request, reply); if (!owner) return;
    return dto(get(owner, request.params.id));
  });
  app.post<UploadRoute>(`${base}/:id`, { ...errors, bodyLimit: 4096 }, async (request, reply) => {
    const owner = authorize(request, reply, true); if (!owner) return;
    const write = fence(request, reply, owner);
    const id = request.params.id;
    const source = parseUploadSource(request.body);
    if (!source || !isUploadId(id)) return fail(400, 'invalid_upload_source');
    if (source.sizeBytes > maxBytes) fail(413, 'file_too_large_or_invalid');
    return commit(() => {
      write.check();
      const existing = find(owner, id);
      if (existing) {
        if (existing.epoch !== write.epoch) fail(409, 'records_generation_changed');
        if (existing.name !== source.name || existing.mime_type !== source.mimeType || existing.size_bytes !== source.sizeBytes || existing.fingerprint !== source.fingerprint) {
          fail(409, 'upload_source_changed');
        }
        return dto(existing, write.epoch);
      }
      sweep();
      const budget = store.statement(`SELECT COUNT(*) AS total, COALESCE(SUM(size_bytes),0) AS reserved,
        COUNT(CASE WHEN owner_id=? THEN 1 END) AS personal, COALESCE(SUM(CASE WHEN owner_id=? THEN size_bytes ELSE 0 END),0) AS personal_bytes
        FROM file_upload_sessions WHERE staging_cleaned=0`).get(owner, owner) as { total: number; reserved: number; personal: number; personal_bytes: number };
      if (budget.personal >= 4 || budget.total >= 32 || budget.personal_bytes + source.sizeBytes > 768 * uploadChunkBytes
        || budget.reserved + source.sizeBytes > 4096 * uploadChunkBytes) fail(429, 'upload_session_limit');
      write.check();
      store.statement('INSERT INTO file_upload_sessions(owner_id,id,file_id,epoch,name,mime_type,size_bytes,fingerprint,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(owner, id, fileOperationId(owner, id, 'upload-session'), write.epoch, source.name, source.mimeType, source.sizeBytes, source.fingerprint, Date.now() + expiryMs);
      reply.code(201);
      return dto(get(owner, id), write.epoch);
    });
  });

  // Bound transport memory independently of the number of server-side sessions.
  const receiving = new Set<string>();
  app.patch<UploadRoute>(`${base}/:id`, errors, async (request, reply) => {
    const owner = authorize(request, reply, true); if (!owner) return;
    const write = fence(request, reply, owner);
    const id = request.params.id;
    const initial = get(owner, id);
    checkOpen(initial, write.epoch);
    const rawOffset = request.query.offset;
    if (typeof rawOffset !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(rawOffset)) fail(400, 'invalid_upload_offset');
    const offset = Number(rawOffset);
    if (offset !== initial.byte_offset) fail(409, 'upload_offset_changed');
    const length = Math.min(uploadChunkBytes, initial.size_bytes - offset);
    const declared = request.headers['content-length'];
    if (!(request.body instanceof Readable) || request.headers['content-type'] !== 'application/octet-stream'
      || length < 1 || declared !== undefined && declared !== String(length)) return fail(413, 'invalid_upload_chunk');
    if (receiving.has(initial.file_id)) fail(409, 'upload_chunk_inflight');
    if (receiving.size >= 16) fail(429, 'upload_session_limit');
    receiving.add(initial.file_id);
    try {
      const buffer = Buffer.alloc(length);
      let bytes = 0;
      const body = addAbortSignal(AbortSignal.timeout(30_000), request.body);
      for await (const part of body) {
        if (!Buffer.isBuffer(part) || bytes + part.length > length) fail(413, 'invalid_upload_chunk');
        part.copy(buffer, bytes);
        bytes += part.length;
      }
      if (bytes !== length) fail(413, 'invalid_upload_chunk');
      return commit(() => {
        write.check();
        const row = get(owner, id);
        checkOpen(row, write.epoch);
        if (offset !== row.byte_offset) fail(409, 'upload_offset_changed');
        const flags = fs.constants.O_RDWR | safeOpen | (offset === 0 ? fs.constants.O_CREAT : 0);
        const fd = fs.openSync(path.join(filesDir, stagingName(row.file_id)), flags, 0o600);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size < offset || stat.nlink !== 1) fail(409, 'upload_staging_changed');
          // SQLite wins on restart: discard any uncommitted suffix before reuse.
          if (stat.size !== offset) fs.ftruncateSync(fd, offset);
          for (let written = 0; written < length;) {
            const count = fs.writeSync(fd, buffer, written, length - written, offset + written);
            if (!count) fail(500, 'upload_session_unavailable');
            written += count;
          }
          fs.fsyncSync(fd);
          if (offset === 0) syncDirectory();
        } finally { fs.closeSync(fd); }
        write.check();
        checkOpen(row, write.epoch);
        store.statement('UPDATE file_upload_sessions SET byte_offset=? WHERE owner_id=? AND id=?').run(offset + length, owner, id);
        return dto({ ...row, byte_offset: offset + length }, write.epoch);
      });
    } finally { receiving.delete(initial.file_id); }
  });

  const finalizing = new Set<string>();
  app.post<UploadRoute>(`${base}/:id/finalize`, { ...errors, bodyLimit: 1024 }, async (request, reply) => {
    const owner = authorize(request, reply, true); if (!owner) return;
    const write = fence(request, reply, owner);
    const row = get(owner, request.params.id);
    if (row.epoch !== write.epoch) fail(409, 'records_generation_changed');
    if (row.finalized) return dto(row, write.epoch);
    checkOpen(row, write.epoch);
    if (row.byte_offset !== row.size_bytes) fail(409, 'upload_incomplete');
    if (finalizing.has(row.file_id)) fail(409, 'upload_finalize_inflight');
    if (finalizing.size >= 4) fail(429, 'upload_session_limit');
    finalizing.add(row.file_id);
    const staged = path.join(filesDir, stagingName(row.file_id));
    const published = path.join(filesDir, storageName(row.file_id));
    try {
      const fd = await fs.promises.open(staged, fs.constants.O_RDONLY | safeOpen);
      try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.size !== row.size_bytes) fail(409, 'upload_staging_changed');
        const fingerprint = createHash('sha256');
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(Math.min(row.size_bytes, uploadChunkBytes));
        for (let pos = 0; pos < row.size_bytes;) {
          const length = Math.min(buffer.length, row.size_bytes - pos);
          for (let read = 0; read < length;) {
            const { bytesRead } = await fd.read(buffer, read, length - read, pos + read);
            if (!bytesRead) fail(409, 'upload_staging_changed');
            read += bytesRead;
          }
          const chunk = buffer.subarray(0, length);
          hash.update(chunk);
          fingerprint.update(createHash('sha256').update(chunk).digest());
          pos += length;
          write.check();
          checkOpen(row, write.epoch);
        }
        if (fingerprint.digest('hex') !== row.fingerprint) fail(409, 'upload_source_changed');
        const sha256 = hash.digest('hex');
        const receipt = commit(() => {
          write.check();
          const current = get(owner, row.id);
          if (current.epoch !== write.epoch) fail(409, 'records_generation_changed');
          if (current.finalized) return dto(current, write.epoch);
          checkOpen(current, write.epoch);
          const matches = (candidate: fs.Stats) => candidate.isFile() && candidate.dev === stat.dev && candidate.ino === stat.ino && candidate.size === stat.size && candidate.mtimeMs === stat.mtimeMs;
          if (!matches(fs.lstatSync(staged))) fail(409, 'upload_staging_changed');
          // A crash before SQL commit can leave our link. Never replace an
          // existing path, and accept that link only for the same staged inode.
          if (store.statement('SELECT 1 FROM files WHERE id=? OR storage_name=?').get(row.file_id, storageName(row.file_id))) fail(409, 'upload_publish_conflict');
          try { fs.linkSync(staged, published); }
          catch (error) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
            if (!matches(fs.lstatSync(published))) fail(409, 'upload_publish_conflict');
          }
          syncDirectory();
          write.check();
          checkOpen(current, write.epoch);
          store.statement('INSERT INTO files(id,owner_id,storage_name,original_name,mime_type,size_bytes,sha256,created_at) VALUES(?,?,?,?,?,?,?,?)')
            .run(row.file_id, owner, storageName(row.file_id), safeFileName(row.name), row.mime_type, row.size_bytes, sha256, new Date().toISOString());
          store.statement('UPDATE file_upload_sessions SET finalized=1 WHERE owner_id=? AND id=?').run(owner, row.id);
          return dto({ ...current, finalized: 1, file_available: 1 }, write.epoch);
        });
        try { commit(() => { write.check(); cleanup({ file_id: row.file_id, finalized: 1 }); }); }
        catch (error) { request.log.warn({ err: error }, 'Upload staging cleanup deferred'); }
        return receipt;
      } finally { await fd.close(); }
    } finally { finalizing.delete(row.file_id); }
  });
}
