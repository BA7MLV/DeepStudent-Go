export const uploadChunkBytes = 1024 * 1024;
export const uploadSizeLimit = 512 * uploadChunkBytes;

export const isUploadId = (value: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const isDigest = (value: string) => /^[a-f0-9]{64}$/.test(value);

export interface UploadSource {
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** SHA-256 of the concatenated raw SHA-256 digests of consecutive uploadChunkBytes slices. */
  fingerprint: string;
}

export interface FileUploadSession extends UploadSource {
  id: string;
  epoch: string;
  offset: number;
  expiresAt: string;
  status: 'open' | 'expired' | 'stale' | 'completed';
  fileId: string | null;
  fileAvailable: boolean;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseUploadSource(value: unknown): UploadSource | undefined {
  if (!object(value)) return;
  const { name, mimeType, sizeBytes, fingerprint } = value;
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\p{Cc}\p{Cs}\\/]/u.test(name)
    || typeof mimeType !== 'string' || mimeType.length > 200 || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)
    || typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1
    || typeof fingerprint !== 'string' || !isDigest(fingerprint)) return;
  return { name, mimeType, sizeBytes, fingerprint };
}

export function validateUploadSession(value: unknown): FileUploadSession {
  const source = parseUploadSource(value);
  if (source && object(value)) {
    const { id, epoch, offset, expiresAt, status, fileId, fileAvailable } = value;
    if (typeof id === 'string' && isUploadId(id) && typeof epoch === 'string' && epoch.length > 0 && epoch.length <= 256
      && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset <= source.sizeBytes
      && (offset === source.sizeBytes || offset % uploadChunkBytes === 0)
      && typeof expiresAt === 'string' && Number.isFinite(Date.parse(expiresAt))
      && (status === 'open' || status === 'expired' || status === 'stale' || status === 'completed')
      && (typeof fileId === 'string' || fileId === null)
      && typeof fileAvailable === 'boolean' && source.sizeBytes <= uploadSizeLimit
      && (status === 'completed'
        ? offset === source.sizeBytes && typeof fileId === 'string' && isUploadId(fileId)
        : fileId === null && !fileAvailable)) return { ...source, id, epoch, offset, expiresAt, status, fileId, fileAvailable };
  }
  throw new Error('server_contract_violation:file_upload_session');
}

export function validateUploadSessions(value: unknown) {
  if (!object(value) || typeof value.maxBytes !== 'number' || !Number.isSafeInteger(value.maxBytes)
    || value.maxBytes < 1 || value.maxBytes > uploadSizeLimit || !Array.isArray(value.sessions) || value.sessions.length > 24) {
    throw new Error('server_contract_violation:file_upload_sessions');
  }
  return { maxBytes: value.maxBytes, sessions: value.sessions.map(validateUploadSession) };
}
