import { uploadChunkBytes, validateUploadSession, validateUploadSessions, type FileUploadSession, type UploadSource } from '@wangke/contracts/file-upload-sessions';
import { request } from '../api/serverClient';
import { type AccountLifetime } from './account-lifecycle';
import { captureExitDispatch } from './exit-review';
import { dataGeneration, generationChanged } from './data-generation';

const root = '/files/upload-sessions';

export function uploadSessionReader(lifetime: AccountLifetime, signal: AbortSignal) {
  const query = new URLSearchParams({ owner: lifetime.account });
  const read = async <T>(route: string, validate: (input: unknown) => T) => {
    lifetime.assertCurrent();
    signal.throwIfAborted();
    const result = await request(`${root}${route}?${query}`, { cache: 'no-store', signal }, validate);
    lifetime.assertCurrent();
    signal.throwIfAborted();
    return result;
  };
  function validateId(id: string, session: FileUploadSession) {
    if (session.id !== id) throw new Error('server_contract_violation:file_upload_session_identity');
    return session;
  }
  return {
    list: () => read('', validateUploadSessions),
    get: (id: string) => read(`/${encodeURIComponent(id)}`, value => validateId(id, validateUploadSession(value))),
  };
}

/** An explicit gesture permits only this chain of writes, on this lifetime and generation. */
export function uploadSessionWriter(lifetime: AccountLifetime, signal: AbortSignal) {
  const epoch = dataGeneration(lifetime);
  const canDispatch = captureExitDispatch(lifetime);
  const check = () => {
    lifetime.assertCurrent();
    signal.throwIfAborted();
    if (!canDispatch()) throw new Error('client_exit_review_open');
  };
  const write = async (id: string, suffix: string, method: string, body?: Blob | string, offset?: number) => {
    check();
    const query = new URLSearchParams({ owner: lifetime.account });
    if (offset !== undefined) query.set('offset', String(offset));
    const headers: Record<string, string> = { 'X-Wangke-Data-Epoch': epoch };
    if (body instanceof Blob) headers['Content-Type'] = 'application/octet-stream';
    const result = await request(`${root}/${encodeURIComponent(id)}${suffix}?${query}`, { method, body, signal, headers, cache: 'no-store' }, validateUploadSession);
    check();
    if (result.id !== id || result.epoch !== epoch) throw new Error('server_contract_violation:file_upload_session_identity');
    return result;
  };
  const checkCurrent = (session: FileUploadSession) => {
    check();
    if (session.epoch !== epoch || session.status === 'stale') throw new Error(generationChanged);
  };
  return {
    check,
    create: (id: string, source: UploadSource) => write(id, '', 'POST', JSON.stringify(source)),
    finalize: (session: FileUploadSession) => { checkCurrent(session); return write(session.id, '/finalize', 'POST'); },
    async send(session: FileUploadSession, file: File, source: UploadSource, receive: (row: FileUploadSession) => void) {
      checkCurrent(session);
      if (source.name !== session.name || source.sizeBytes !== session.sizeBytes || source.fingerprint !== session.fingerprint) throw new Error('upload_source_changed');
      if (session.status === 'completed') return;
      if (session.status !== 'open') throw new Error('upload_session_expired');
      let offset = session.offset;
      while (offset < session.sizeBytes) {
        const end = Math.min(offset + uploadChunkBytes, session.sizeBytes);
        const next = await write(session.id, '', 'PATCH', file.slice(offset, end), offset);
        if (next.offset !== end) throw new Error('server_contract_violation:file_upload_offset');
        receive(next);
        offset = next.offset;
      }
    },
  };
}

export async function verifyUploadSource(file: File, maxBytes: number, check: () => void): Promise<UploadSource> {
  if (file.size < 1 || file.size > maxBytes) throw new Error('file_too_large_or_invalid');
  // Web Crypto is not streaming. Hash bounded slices then their binary digests
  // so verification covers every original byte without a whole-file buffer.
  const digests = new Uint8Array(Math.ceil(file.size / uploadChunkBytes) * 32);
  for (let offset = 0, index = 0; offset < file.size; offset += uploadChunkBytes, index++) {
    check();
    const bytes = await file.slice(offset, offset + uploadChunkBytes).arrayBuffer();
    check();
    digests.set(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), index * 32);
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', digests));
  check();
  return {
    name: file.name,
    mimeType: /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream',
    sizeBytes: file.size,
    fingerprint: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
  };
}
