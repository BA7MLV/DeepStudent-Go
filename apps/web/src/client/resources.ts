import type { ResourceDirectory, ResourceOperation } from '@wangke/contracts/resources';
import type { ProjectDto } from '@wangke/contracts/projects';
import { db } from '../store/db';
import { cloud } from '../cloud/state';
import { serverRuntime, isCurrentServerRuntime } from './bootstrap';
import { enqueueResourceCommand, startResourceCommands } from './resource-commands';
import { encodeRecoveryValue } from '../cloud/recovery-export';
import { serverClient } from '../api/serverClient';
import { accountLifetime } from './account-lifecycle';
import { downloadRecoveryJson } from '../cloud/recovery-export';

export const RESOURCE_PAGE_SIZE = 500;

export async function readResources(projectId?: string, path = '', archived = true, cursor?: string, limit?: number): Promise<ResourceDirectory> {
  const owner = cloud.userId, runtime = await serverRuntime(owner);
  const value = await runtime.read({ kind: 'resources', ...(projectId ? { projectId } : {}), path, archived,
    ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) });
  if (owner !== cloud.userId || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
  return value.value as unknown as ResourceDirectory;
}

export async function readResourceFolder(folderId?: number): Promise<ResourceDirectory> {
  const owner = cloud.userId, runtime = await serverRuntime(owner);
  const value = await runtime.read({ kind: 'resources', path: '', archived: true, ...(folderId === undefined ? {} : { folderId }) });
  if (owner !== cloud.userId || !isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
  return value.value as unknown as ResourceDirectory;
}

export async function resourceCommand(operation: ResourceOperation, operationId?: string, dispatch?: () => boolean) {
  if (operation.kind === 'upload') throw new Error('resource_upload_original_missing');
  return enqueueResourceCommand(operation, undefined, operationId, false, dispatch);
}

/** Static mode keeps local storage. Server mode never falls back to a local
 * authoritative write when the domain command is offline or rejected. */
export async function recordMediaDuration(courseId: string, duration: number, dispatch?: () => boolean) {
  await recordCourseFact({ kind: 'recordMediaDuration', courseId, duration }, dispatch);
}
export async function recordPlayback(courseId: string, position: number, finished?: boolean, dispatch?: () => boolean) {
  await recordCourseFact({ kind: 'recordPlayback', courseId, position, positionAt: Date.now(), ...(finished === undefined ? {} : { finished }) }, dispatch);
}
export async function recordReadingPosition(courseId: string, unit: number, dispatch?: () => boolean) {
  await recordCourseFact({ kind: 'recordReadingPosition', courseId, unit, positionAt: Date.now() }, dispatch);
}
export async function setReadingView(courseId: string, view: 'raw' | 'blocks', dispatch?: () => boolean) {
  await recordCourseFact({ kind: 'setReadingView', courseId, view }, dispatch);
}
async function recordCourseFact(operation: Extract<ResourceOperation, { kind: 'recordMediaDuration' | 'recordPlayback' | 'recordReadingPosition' | 'setReadingView' }>, dispatch?: () => boolean) {
  // The committed records projection owns cache revision/order. Do not replace
  // an entire course with a potentially late command response.
  await enqueueResourceCommand(operation, undefined, undefined, true, dispatch);
}

export async function uploadResource(projectId: string, path: string, blob: Blob, dispatch?: () => boolean, waitFor?: Promise<void>): Promise<{ path: string; size: number }> {
  const result = await enqueueResourceCommand({ kind: 'upload', projectId, path, size: blob.size, contentType: blob.type }, blob, undefined, false, dispatch, waitFor);
  if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.path !== 'string' || typeof result.size !== 'number') throw new Error('resource_upload_receipt_mismatch');
  return { path: result.path, size: result.size };
}

/** Retain the whole selection now without reading/dispatching large Blobs in parallel. */
export function uploadResourceSelection(projectId: string, files: File[], pathFor: (file: File) => string, dispatch?: () => boolean) {
  let previous = Promise.resolve();
  return Promise.all(files.map(file => {
    const result = uploadResource(projectId, pathFor(file), file, dispatch, previous).then(value => ({ file, value }), error => ({ file, error }));
    previous = result.then(() => {});
    return result;
  }));
}

/** The projection always re-reads the FIRST page on change; accumulated pages
 * are the caller's concern and must be reset when the projection replaces. */
export function followResources(projectId: string | undefined, path: string, changed: (directory: ResourceDirectory, ready: boolean) => void, failed: (error: unknown) => void, limit?: number) {
  return followResourceProjection({ kind: 'resources', ...(projectId ? { projectId } : {}), path, archived: true, ...(limit === undefined ? {} : { limit }) }, changed, failed);
}

export function followResourceTrash(changed: (value: { projects: (ProjectDto & { deletedAt: string })[] }) => void, failed: (error: unknown) => void) {
  return followResourceProjection({ kind: 'resourceTrash' }, changed, failed);
}

/** Shared multiplexed document query/watch; reconnect always reads a fresh baseline. */
export function followDocument<T = { content?: string; text?: string }>(request: Extract<import('@wangke/contracts/client-runtime').RuntimeRead, { kind: 'courseDocument' | 'systemDocument' | 'systemDirectory' }>, changed: (document: T) => void, failed: (error: unknown) => void) {
  const owner = cloud.userId;
  let stopped = false, off: (() => void) | undefined, release: (() => void) | undefined;
  void serverRuntime(owner).then(runtime => {
    if (stopped || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) return;
    const model = runtime.document(request);
    const refresh = () => {
      if (stopped || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) return;
      const snapshot = model.getSnapshot();
      if (snapshot.status === 'ready' && snapshot.data) changed(snapshot.data as T);
      else if (snapshot.status === 'error') failed(snapshot.error);
    };
    off = model.subscribe(refresh); release = model.acquire(); refresh();
  }).catch(error => { if (!stopped && owner === cloud.userId) failed(error); });
  return () => { stopped = true; off?.(); release?.(); };
}

function followResourceProjection<Value>(request: Extract<import('@wangke/contracts/client-runtime').RuntimeRead, { kind: 'resources' | 'resourceTrash' }>, changed: (value: Value, ready: boolean) => void, failed: (error: unknown) => void) {
  const owner = cloud.userId;
  let stopped = false, off: (() => void) | undefined, release: (() => void) | undefined;
  void serverRuntime(owner).then(runtime => {
    if (stopped || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) return;
    const model = runtime.resources(request);
    const refresh = () => {
      if (stopped || owner !== cloud.userId || !isCurrentServerRuntime(runtime)) return;
      const snapshot = model.getSnapshot();
      // Reuse a retained directory while its new stream checks for changes.
      // The server still authorizes every command and checks file revisions.
      if (snapshot.data !== undefined) changed(snapshot.data as unknown as Value, snapshot.status === 'ready');
      if (snapshot.status === 'error') failed(snapshot.error);
    };
    off = model.subscribe(refresh); release = model.acquire(); refresh();
  }).catch(error => { if (!stopped && owner === cloud.userId) failed(error); });
  return () => { stopped = true; off?.(); release?.(); };
}

const historyPrefixes = ['resource-command:', 'resource-completed:', 'resource-archived:'];
type HistoryValue = { operationId?: string; request?: { operationId: string; operation: ResourceOperation }; legacy?: { transaction: string } };
type HistoryRow = { id: string; value: HistoryValue & { stored?: { value: HistoryValue } } };

export async function listResourceHistory() {
  const lifetime = accountLifetime(cloud.userId), database = db;
  const keys = await database.table<HistoryRow>('_cloudMeta').where('id').startsWithAnyOf(historyPrefixes).primaryKeys();
  lifetime.assertCurrent();
  return keys.map(String);
}

export async function inspectResourceHistory(key: string) {
  if (!historyPrefixes.some(prefix => key.startsWith(prefix))) throw new Error('resource_command_not_found');
  const lifetime = accountLifetime(cloud.userId), database = db;
  const row = await database.table<HistoryRow>('_cloudMeta').get(key);
  lifetime.assertCurrent();
  if (!row || database !== db) throw new Error('resource_command_not_found');
  const value = row.value.stored?.value ?? row.value;
  const operationId = value.legacy?.transaction ?? value.request?.operationId ?? value.operationId;
  return { row, operationId, operation: value.request?.operation };
}

export async function checkResourceHistoryReceipt(key: string) {
  const lifetime = accountLifetime(cloud.userId);
  const { operationId } = await inspectResourceHistory(key);
  lifetime.assertCurrent();
  if (!operationId) throw new Error('resource_command_not_found');
  const receipt = await serverClient.originalReceipt(operationId, 'command', lifetime.signal);
  lifetime.assertCurrent();
  return receipt;
}

export async function readCurrentResourceText(id: string) {
  const lifetime = accountLifetime(cloud.userId);
  const operation = startResourceCommands(lifetime).get(id)?.value.request.operation;
  if (!operation || !('text' in operation)) return;
  if (operation.kind === 'saveProjectText') {
    const document = await serverClient.projectText(operation.projectId, operation.path);
    lifetime.assertCurrent();
    return document.text;
  }
  const runtime = await serverRuntime(lifetime.account);
  lifetime.assertCurrent();
  const { value } = await runtime.read({ kind: 'courseDocument', courseId: operation.courseId });
  lifetime.assertCurrent();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const text = value.content ?? value.text;
  return typeof text === 'string' ? text : undefined;
}

export async function downloadResourceOriginal(id: string, historical: boolean) {
  const lifetime = accountLifetime(cloud.userId);
  const stored = historical ? (await inspectResourceHistory(id)).row : startResourceCommands(lifetime).get(id);
  if (!stored) throw new Error('resource_command_not_found');
  const value = await encodeRecoveryValue(stored);
  downloadRecoveryJson(JSON.stringify(value), 'wangke-resource-original', lifetime);
}
