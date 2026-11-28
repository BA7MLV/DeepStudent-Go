import { create } from 'zustand';
import { canonicalResourceIntent, type ResourceCommand, type ResourceOperation } from '@wangke/contracts/resources';
import type { RuntimeJson, RuntimeReceipt } from '@wangke/contracts/client-runtime';
import { request } from '../api/serverClient';
import { cloud } from '../cloud/state';
import i18n from '../i18n';
import { accountLifetime, type AccountLifetime } from './account-lifecycle';
import { serverRuntime, isCurrentServerRuntime } from './bootstrap';
import { dataGeneration, generationChanged, hasDataGeneration } from './data-generation';
import { captureExitDispatch } from './exit-review';
import { registerPageOriginals } from './page-originals';

type Upload = Extract<ResourceOperation, { kind: 'upload' }>;
type ResourceInput = ResourceOperation | Omit<Upload, 'sha256'>;
type State = 'queued' | 'uncertain' | 'failed' | 'conflict';
type Dispatch = () => boolean;
type Draft = {
  id: string; operation: ResourceInput; epoch?: string; blob?: Blob; callerId?: string; delivery?: ResourceCommand['delivery'];
  request?: ResourceCommand; digest?: string; state: State; sent: boolean; errorCode?: string;
  flight?: Promise<RuntimeJson>; timer?: ReturnType<typeof setTimeout>;
};
export type ResourceIssue = { id: string; label: string; state: State; message: string; hasDraft: boolean; retryable: boolean; busy: boolean };
export const useResourceCommands = create<{ pending: number; issues: ResourceIssue[] }>(() => ({ pending: 0, issues: [] }));

const factKinds = new Set(['recordMediaDuration', 'recordPlayback', 'recordReadingPosition', 'setReadingView']);
const group = (operation: ResourceInput) => factKinds.has(operation.kind) && 'courseId' in operation ? `${operation.kind}:${operation.courseId}` : undefined;
const conflict = (code: string) => /conflict|file_exists/.test(code);
const retryable = (code: string) => ['resource_retryable', 'project_busy', 'transport_unavailable', 'gateway/internal', 'gateway/unavailable', 'gateway/timeout', 'client/uncertain', 'resource_upload_in_progress', 'resource_upload_uncertain', 'resource_uncertain'].includes(code)
  || /^http_(408|425|429|5\d\d)$/.test(code);
const text = (key: State | 'generation' | 'folder' | 'organize' | 'operation') => i18n.t(`browserStorage.resource.${key}`, { ns: 'settings' });
const statusMessage = (state: State, code?: string) => code === generationChanged || code === 'resource_scope_changed' ? text('generation') : text(state);

export function resourceOperationLabel(operation: ResourceInput | { kind: 'legacyReview' }) {
  if ('path' in operation) return operation.path || text('folder');
  if ('name' in operation && operation.name) return operation.name;
  return operation.kind === 'moveLibrarySelection' || operation.kind === 'organizeCourses' ? text('organize') : text('operation');
}

function failureCode(error: Error & { code?: string; detail?: { code?: string }; status?: number }) {
  return error.detail?.code ?? error.code ?? (error.status ? `http_${error.status}` : 'transport_unavailable');
}

const hash = async (value: BufferSource) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', value))]
  .map(byte => byte.toString(16).padStart(2, '0')).join('');
const hashText = (value: string) => hash(new TextEncoder().encode(value));

function isJson(value: unknown): value is RuntimeJson {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)
    || (Array.isArray(value) ? value.every(isJson) : !!value && typeof value === 'object' && Object.values(value).every(isJson));
}
function validateReceipt(value: unknown): RuntimeReceipt {
  if (value && typeof value === 'object' && 'resourceEpoch' in value && typeof value.resourceEpoch === 'string' && 'status' in value) {
    const { resourceEpoch, status } = value;
    if (status === 'missing' || status === 'pending') return { resourceEpoch, status };
    if ((status === 'failed' || status === 'uncertain') && 'code' in value && typeof value.code === 'string') return { resourceEpoch, status, code: value.code };
    if (status === 'completed' && 'value' in value && isJson(value.value)) return { resourceEpoch, status, value: value.value };
  }
  throw new Error('server_contract_violation:resource_receipt');
}
function validateUpload(value: unknown) {
  if (value && typeof value === 'object' && 'kind' in value && value.kind === 'resourceUpload' && 'path' in value && typeof value.path === 'string'
    && 'size' in value && typeof value.size === 'number' && Number.isSafeInteger(value.size) && 'sha256' in value && typeof value.sha256 === 'string'
    && 'projectId' in value && typeof value.projectId === 'string') {
    return { kind: value.kind, path: value.path, size: value.size, sha256: value.sha256, projectId: value.projectId };
  }
  throw new Error('server_contract_violation:resource_upload');
}
function uploadResult(value: RuntimeJson, operation: Upload) {
  const result = validateUpload(value);
  // The existing upload endpoint normalizes the filename and chooses image
  // extensions from inspected bytes. The receipt path is that installed path.
  if (result.projectId !== operation.projectId || result.size !== operation.size || result.sha256 !== operation.sha256) {
    throw new Error('resource_upload_receipt_mismatch');
  }
  return result;
}

const controllers = new WeakMap<AccountLifetime, ReturnType<typeof resourceController>>();

function resourceController(lifetime: AccountLifetime) {
  const drafts = new Map<string, Draft>();
  const stream = crypto.randomUUID();
  let sequence = 0;
  const publish = () => {
    if (!lifetime.current()) return;
    const issues = [...drafts.values()].map((draft): ResourceIssue => ({
      id: draft.id, label: resourceOperationLabel(draft.operation), state: draft.state,
      message: statusMessage(draft.state, draft.errorCode), hasDraft: 'text' in draft.operation || !!draft.blob,
      retryable: draft.state === 'queued' || draft.state === 'uncertain', busy: !!draft.flight,
    }));
    useResourceCommands.setState({ issues, pending: issues.filter(issue => issue.retryable).length });
  };
  const original = (draft: Draft) => ({
    // Before an asynchronous hash completes the Blob is already an original.
    request: structuredClone(draft.request ?? { operationId: draft.id, epoch: draft.epoch, operation: draft.operation, delivery: draft.delivery }),
    blob: draft.blob, state: draft.state, sent: draft.sent, errorCode: draft.errorCode,
  });
  registerPageOriginals(lifetime, () => [...drafts.values()].map(draft => ({
    kind: draft.state === 'queued' ? 'resourceQueued' : draft.state === 'conflict' ? 'resourceConflict'
      : draft.state === 'failed' ? 'resourceFailed' : 'resourceUnconfirmed',
    key: draft.request?.operationId ?? draft.id, input: original(draft),
  })));
  lifetime.own(() => {
    for (const draft of drafts.values()) clearTimeout(draft.timer);
    drafts.clear();
    useResourceCommands.setState({ pending: 0, issues: [] });
  });
  const failure = (draft: Draft) => Object.assign(new Error(statusMessage(draft.state, draft.errorCode)), {
    code: draft.errorCode ?? 'resource_pending', operationId: draft.request?.operationId ?? draft.id,
  });
  const mark = (draft: Draft, state: State, code?: string) => { draft.state = state; draft.errorCode = code; publish(); };
  const complete = (draft: Draft, result: RuntimeJson) => {
    lifetime.assertCurrent(); drafts.delete(draft.id); publish(); return result;
  };
  const prepare = async (draft: Draft) => {
    if (!draft.epoch) throw new Error(generationChanged);
    let operation = draft.operation;
    if (operation.kind === 'upload' && !('sha256' in operation)) {
      if (!draft.blob) throw new Error('resource_upload_original_missing');
      operation = { ...operation, sha256: await hash(await draft.blob.arrayBuffer()) };
    }
    const operationId = draft.callerId ? `resource-${await hashText(draft.callerId)}` : draft.id;
    const command: ResourceCommand = { operationId, epoch: draft.epoch, operation, delivery: draft.delivery };
    const digest = await hashText(canonicalResourceIntent(command));
    lifetime.assertCurrent();
    return { command, digest };
  };
  const receipt = async (draft: Draft) => {
    if (!draft.request || !draft.digest) throw new Error('resource_intent_not_prepared');
    const result = await request(`/cloud/resource-receipts/${encodeURIComponent(draft.request.operationId)}?digest=${draft.digest}`,
      { cache: 'no-store', signal: lifetime.signal }, validateReceipt);
    lifetime.assertCurrent();
    return result;
  };
  const applyReceipt = (draft: Draft, result: RuntimeReceipt) => {
    if (result.resourceEpoch !== draft.epoch) { mark(draft, 'failed', generationChanged); throw failure(draft); }
    if (result.status === 'completed') {
      const operation = draft.request!.operation;
      return { confirmed: complete(draft, operation.kind === 'upload' ? uploadResult(result.value, operation) : result.value) };
    }
    if (result.status === 'failed' && !retryable(result.code)) {
      mark(draft, conflict(result.code) ? 'conflict' : 'failed', result.code);
      throw failure(draft);
    }
  };
  const run = (draft: Draft, canDispatch: Dispatch, explicit = false, waitFor?: Promise<void>): Promise<RuntimeJson> => {
    if (draft.flight) return draft.flight;
    clearTimeout(draft.timer);
    const beforeWrite = () => {
      lifetime.assertCurrent();
      if (!canDispatch()) throw Object.assign(new Error('client_exit_review_open'), { code: 'client_exit_review_open' });
      if (navigator.onLine === false) throw Object.assign(new Error('transport_unavailable'), { code: 'transport_unavailable' });
    };
    const flight = (async () => {
      try {
        if (waitFor) await waitFor;
        lifetime.assertCurrent();
        if (!draft.request || !draft.digest) {
          const { command, digest } = await prepare(draft);
          draft.request = command; draft.digest = digest;
        }
        const command = draft.request;
        // Observation gives no new dispatch authority, even on a missing receipt.
        if (draft.sent || explicit || draft.callerId) {
          const confirmed = applyReceipt(draft, await receipt(draft));
          if (confirmed) return confirmed.confirmed;
        }
        beforeWrite();
        const runtime = await serverRuntime(lifetime.account);
        beforeWrite();
        const admitted = runtime.resourceCommand(command);
        draft.sent = true;
        mark(draft, 'uncertain');
        let result = await admitted;
        lifetime.assertCurrent();
        if (!isCurrentServerRuntime(runtime)) throw new Error('client_account_changed');
        const operation = command.operation;
        if (operation.kind === 'upload' && draft.blob) {
          if (result && typeof result === 'object' && !Array.isArray(result) && result.upload === true && result.operationId === command.operationId) {
            beforeWrite();
            result = await request(`/projects/${encodeURIComponent(operation.projectId)}/uploads?operationId=${encodeURIComponent(command.operationId)}`,
              { method: 'POST', body: draft.blob, signal: lifetime.signal, headers: { 'Content-Type': 'application/octet-stream', 'X-Wangke-Data-Epoch': draft.epoch! } }, validateUpload);
            lifetime.assertCurrent();
          }
          result = uploadResult(result, operation);
        }
        return complete(draft, result);
      } catch (error) {
        lifetime.assertCurrent();
        if (draft.state === 'conflict' || draft.state === 'failed') throw error;
        const code = error instanceof Error ? failureCode(error) : 'transport_unavailable';
        if (code === 'client_exit_review_open') throw failure(draft);
        if (draft.sent && retryable(code)) {
          // No reconnect handler or write retry: observe once, then wait for
          // an explicit action if the original cannot be confirmed.
          const observed = await receipt(draft).catch(() => undefined);
          lifetime.assertCurrent();
          if (observed) {
            const confirmed = applyReceipt(draft, observed);
            if (confirmed) return confirmed.confirmed;
          }
        }
        mark(draft, retryable(code) ? draft.sent ? 'uncertain' : 'queued' : conflict(code) ? 'conflict' : 'failed', code);
        throw failure(draft);
      }
    })().finally(() => { draft.flight = undefined; publish(); });
    draft.flight = flight;
    publish();
    return flight;
  };

  const find = (id: string) => drafts.get(id) ?? [...drafts.values()].find(draft => draft.request?.operationId === id);
  return {
    async enqueue(operation: ResourceInput, blob: Blob | undefined, callerId: string | undefined, coalesce: boolean, canDispatch: Dispatch, waitFor?: Promise<void>) {
      const epoch = hasDataGeneration(lifetime) ? dataGeneration(lifetime) : undefined;
      const id = `resource-${crypto.randomUUID()}`;
      if (callerId) {
        const old = [...drafts.values()].find(draft => draft.callerId === callerId);
        if (old) {
          if (JSON.stringify(operation) !== JSON.stringify(old.operation) || blob !== old.blob) throw new Error('resource_operation_id_reused');
          // Calling the producer again cannot silently re-arm an attempt.
          if (old.flight) return old.flight;
          throw failure(old);
        }
      }
      const key = coalesce ? group(operation) : undefined;
      let blocked = false;
      if (key) for (const old of drafts.values()) {
        if (group(old.operation) !== key) continue;
        if (operation.kind === 'recordPlayback' && operation.finished === undefined && old.operation.kind === 'recordPlayback') {
          operation = { ...operation, finished: old.operation.finished };
        }
        // Keep one unresolved attempt and one newest unsent progress sample.
        if (!old.flight && !old.sent && old.state === 'queued') { clearTimeout(old.timer); drafts.delete(old.id); }
        else blocked = true;
      }
      const draft: Draft = { id, operation: structuredClone(operation), epoch, blob, callerId, state: 'queued', sent: false,
        delivery: key ? { stream, sequence: ++sequence } : undefined };
      drafts.set(id, draft);
      if (!epoch) {
        // A later read must not give an original captured without write
        // authority a generation. Keep the bytes exportable, not retryable.
        mark(draft, 'failed', generationChanged);
        throw failure(draft);
      }
      if (!key) return run(draft, canDispatch, false, waitFor);
      if (!blocked && canDispatch() && navigator.onLine !== false) {
        draft.timer = setTimeout(() => { if (canDispatch()) void run(draft, canDispatch).catch(() => {}); }, 400);
      }
      publish();
    },
    get(id: string) { const draft = find(id); return draft ? { id: draft.id, value: original(draft) } : undefined; },
    async check(id: string) {
      const draft = find(id);
      if (!draft) throw new Error('resource_original_requires_recovery');
      if (!draft.sent) return undefined;
      const result = await receipt(draft);
      if (!draft.flight && drafts.has(draft.id)) {
        try { applyReceipt(draft, result); }
        catch { if (result.status === 'completed') return { status: 'uncertain' } as const; }
      }
      return result;
    },
    retry(id: string, canDispatch: Dispatch) {
      const draft = find(id);
      if (!draft) throw new Error('resource_original_requires_recovery');
      if (draft.state === 'conflict' || draft.state === 'failed') throw failure(draft);
      return run(draft, canDispatch, true);
    },
  };
}

export function startResourceCommands(lifetime = accountLifetime(cloud.userId)) {
  lifetime.assertCurrent();
  let controller = controllers.get(lifetime);
  if (!controller) { controller = resourceController(lifetime); controllers.set(lifetime, controller); }
  return controller;
}

export function enqueueResourceCommand(operation: ResourceInput, blob?: Blob, operationId?: string, coalesce = false, dispatch?: Dispatch, waitFor?: Promise<void>) {
  const lifetime = accountLifetime(cloud.userId), canDispatch = captureExitDispatch(lifetime);
  return startResourceCommands(lifetime).enqueue(operation, blob, operationId, coalesce, () => canDispatch() && (dispatch?.() ?? true), waitFor);
}

export async function retryResourceCommand(id: string) {
  const lifetime = accountLifetime(cloud.userId);
  return startResourceCommands(lifetime).retry(id, captureExitDispatch(lifetime));
}
