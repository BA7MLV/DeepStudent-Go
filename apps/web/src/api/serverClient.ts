import type {
  AgentProfileDto,
  BootstrapStatusDto,
  MessageDto,
  ThreadDto,
  ProjectDto, ProjectDetailDto, ProjectPolicy, ProjectRole, ProjectFileDto, ProjectTextDto,
  BotSnapshot, BotMessagePage, BotSyncState, BotThreadPage,
} from '@wangke/contracts';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import { apiUrl } from './base';
import { accountLifecycle, type AccountLifetime } from '../client/account-lifecycle';
import { dataGeneration } from '../client/data-generation';
import { validateApprovalDto, validateBotTextDraft, validateBotTextDraftReceipt, validateFileDto, validateLearningReceiptLookup, validateOriginalReceipt, validateSentBotMessage, validateSession, validateThreadQuestionDto, validateThreadRunDto,
  type ApprovalDto, type BotTextDraftWrite, type FileDto, type Session, type ThreadQuestionDto, type ThreadRunDto } from '@wangke/contracts/server-dto';

const API_ROOT = apiUrl('/api/v1');
let authenticatedIdentity: string | null | undefined;

export class ServerApiError extends Error {
  status: number;
  code: string;
  retryAfterMs?: number;
  constructor(status: number, code: string) {
    super(code);
    this.name = 'ServerApiError';
    this.status = status;
    this.code = code;
  }
}

export async function request<T>(path: string, init: RequestInit = {}, validate?: (value: unknown) => T): Promise<T> {
  const response = await fetch(`${API_ROOT}${path}`, {
    credentials: 'include',
    ...init,
    headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ServerApiError(response.status, typeof body?.error === 'string' ? body.error : `http_${response.status}`);
  // 外部数据在信任边界校验:没有校验器的调用点保持原行为,新增端点必须带校验器。
  return validate ? validate(body) : body as T;
}

export type { ApprovalDto, FileDto, Session, ThreadQuestionDto, ThreadRunDto };
export interface ThreadDetail extends ThreadDto { messages: MessageDto[]; participants?: AgentProfileDto[]; approvals?: ApprovalDto[]; questions?: ThreadQuestionDto[]; runs?: ThreadRunDto[]; running?: boolean }

async function accountWrite<T>(path: string, init: RequestInit, lifetime: AccountLifetime | undefined, validate?: (value: unknown) => T) {
  if (!lifetime) throw new Error('client_unauthenticated');
  const epoch = dataGeneration(lifetime);
  const value = await request<T>(path, { ...init, signal: lifetime.signal, headers: { ...init.headers, 'X-Wangke-Data-Epoch': epoch } }, validate);
  lifetime.assertCurrent();
  return value;
}

export const serverClient = {
  bootstrapStatus: () => request<BootstrapStatusDto>('/bootstrap/status'),
  bootstrapInitialize: (adminPassword: string, secret: string) => request<{ initialized: true }>('/bootstrap/initialize', {
    method: 'POST', headers: { 'X-Bootstrap-Secret': secret }, body: JSON.stringify({ adminPassword }),
  }),
  login: (password: string) => request<Pick<Session, 'user' | 'epoch'>>('/auth/password/login', { method: 'POST', body: JSON.stringify({ password }) }),
  passkeyLoginOptions: () => request<PublicKeyCredentialRequestOptionsJSON>('/auth/passkey/login/options', { method: 'POST' }),
  passkeyLoginVerify: (response: AuthenticationResponseJSON) => request<{ verified: true } & Pick<Session, 'user' | 'epoch'>>('/auth/passkey/login/verify', { method: 'POST', body: JSON.stringify(response) }),
  passkeyRegisterOptions: () => request<PublicKeyCredentialCreationOptionsJSON>('/auth/passkey/register/options', { method: 'POST' }),
  passkeyRegisterVerify: (response: RegistrationResponseJSON) => request<{ verified: true }>('/auth/passkey/register/verify', { method: 'POST', body: JSON.stringify(response) }),
  session: async () => {
    const result = await request<Session>('/auth/session', {}, validateSession);
    const identity = result.authenticated ? result.user?.id ?? null : null;
    if (!identity || authenticatedIdentity !== undefined && authenticatedIdentity !== identity) window.dispatchEvent(new Event('wangke:bot-session-ended'));
    authenticatedIdentity = identity;
    return result;
  },
  logout: async (signal?: AbortSignal) => {
    const result = await request('/auth/logout', { method: 'POST', signal }, body => {
      if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true) throw new Error('protocol_logout_unconfirmed');
      return { ok: true } as const;
    });
    signal?.throwIfAborted();
    authenticatedIdentity = null;
    return result;
  },
  resetAccount: (password: string) => request<{ reset: true; initialized: false; bootstrapSecret: string; expiresAt: string }>('/account/reset', { method: 'POST', body: JSON.stringify({ password }) }),
  agents: () => request<{ agents: AgentProfileDto[] }>('/agents'),
  createAgent: (profile: { name: string; role?: string; systemPrompt?: string; avatar?: string }) => request<AgentProfileDto>('/agents', { method: 'POST', body: JSON.stringify(profile) }),
  threads: (projectId?: string) => request<{ threads: ThreadDto[] }>(`/threads${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  threadPage: (projectId?: string, cursor?: string) => {
    const query = new URLSearchParams();
    if (projectId) query.set('projectId', projectId);
    if (cursor) query.set('cursor', cursor);
    return request<BotThreadPage>(`/threads/page?${query}`);
  },
  threadSummary: (id: string) => request<ThreadDto>(`/threads/${encodeURIComponent(id)}/summary`),
  botTextDraft: async (id: string, lifetime: AccountLifetime) => {
    lifetime.assertCurrent();
    const draft = await request(`/threads/${encodeURIComponent(id)}/text-draft`, { cache: 'no-store', signal: lifetime.signal }, validateBotTextDraft);
    lifetime.assertCurrent();
    return draft;
  },
  writeBotTextDraft: async (id: string, draft: BotTextDraftWrite, lifetime: AccountLifetime) => {
    const receipt = await accountWrite(`/threads/${encodeURIComponent(id)}/text-draft`, { method: 'PUT', body: JSON.stringify(draft) }, lifetime, validateBotTextDraftReceipt);
    if (receipt.revision !== draft.operationId) throw new Error('server_contract_violation:bot_text_draft_operation');
    return receipt;
  },
  createThread: (title: string, scope: { projectId?: string; agentId?: string; defaultModel?: import('@wangke/contracts/cloud').TaskModelSelection }, lifetime: AccountLifetime) => accountWrite<ThreadDto>('/threads', { method: 'POST', body: JSON.stringify({ mode: 'bot', title, ...scope }) }, lifetime),
  updateThread: (id: string, value: { title?: string; archived?: boolean }, lifetime: AccountLifetime) => accountWrite<ThreadDto>(`/threads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(value) }, lifetime),
  deleteThread: (id: string, lifetime: AccountLifetime) => accountWrite<{ deleted: true }>(`/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }, lifetime),
  projects: () => request<{ projects: ProjectDto[] }>('/projects'),
  project: (id: string) => request<ProjectDetailDto>(`/projects/${encodeURIComponent(id)}`),
  createProject: (name: string, agentId: string, lifetime: AccountLifetime | undefined) => accountWrite<ProjectDetailDto>('/projects', { method: 'POST', body: JSON.stringify({ name, agentId }) }, lifetime),
  updateProject: (id: string, value: { name?: string; instructions?: string; policy?: ProjectPolicy; archived?: boolean }, lifetime: AccountLifetime | undefined) => accountWrite<ProjectDetailDto>(`/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(value) }, lifetime),
  grantProject: (id: string, agentId: string, role: ProjectRole | null, lifetime: AccountLifetime | undefined) => accountWrite<ProjectDetailDto>(`/projects/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}`, { method: 'PUT', body: JSON.stringify({ role }) }, lifetime),
  projectFiles: (id: string, path = '') => request<{ files: ProjectFileDto[] }>(`/projects/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`),
  projectText: (id: string, path: string) => request<ProjectTextDto>(`/projects/${encodeURIComponent(id)}/text?path=${encodeURIComponent(path)}`),
  projectDownloadUrl: (id: string, path: string) => `${API_ROOT}/projects/${encodeURIComponent(id)}/download?path=${encodeURIComponent(path)}`,
  fileDownloadUrl: (id: string) => `${API_ROOT}/files/${encodeURIComponent(id)}`,
  originalReceipt: (operationId: string, kind: 'task' | 'command', signal: AbortSignal) =>
    request(`/cloud/original-receipts/${encodeURIComponent(operationId)}?kind=${kind}`, { cache: 'no-store', signal }, validateOriginalReceipt),
  learningReceipt: (operationId: string, signal: AbortSignal) =>
    request(`/cloud/learning-receipts/${encodeURIComponent(operationId)}`, { cache: 'no-store', signal }, validateLearningReceiptLookup),
  thread: (id: string) => request<ThreadDetail>(`/threads/${encodeURIComponent(id)}`),
  threadSnapshot: (id: string, signal?: AbortSignal, beforeSeq?: number) => request<BotSnapshot>(`/threads/${encodeURIComponent(id)}/snapshot${beforeSeq ? `?beforeSeq=${beforeSeq}` : ''}`, { signal }),
  threadMessages: (id: string, beforeSeq: number, signal?: AbortSignal) => request<BotMessagePage>(`/threads/${encodeURIComponent(id)}/messages?beforeSeq=${beforeSeq}`, { signal }),
  threadSyncState: (id: string, fromSeq?: number, signal?: AbortSignal, toSeq?: number) => {
    const query = new URLSearchParams();
    if (fromSeq) query.set('fromSeq', String(fromSeq));
    if (toSeq) query.set('toSeq', String(toSeq));
    return request<BotSyncState>(`/threads/${encodeURIComponent(id)}/sync-state?${query}`, { signal });
  },
  threadState: async (id: string) => {
    const result = await request<Pick<ThreadDetail, 'runs' | 'questions' | 'running'>>(`/threads/${encodeURIComponent(id)}/state`);
    if (!result || typeof result !== 'object' || !Array.isArray((result as { runs?: unknown }).runs) || !Array.isArray((result as { questions?: unknown }).questions)) throw new Error('server_contract_violation:thread_state');
    (result as { runs: unknown[] }).runs.forEach(validateThreadRunDto);
    (result as { questions: unknown[] }).questions.forEach(validateThreadQuestionDto);
    return result;
  },
  stopThread: (id: string) => accountWrite<{ stopped: number }>(`/threads/${encodeURIComponent(id)}/stop`, { method: 'POST' }, accountLifecycle.current()),
  cancelRun: (id: string) => accountWrite(`/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }, accountLifecycle.current()),
  sendMessage: async (id: string, message: { content: string; clientNonce: string; kind: 'text' | 'attachment'; target?: { kind: 'run' | 'question'; runId?: string; questionId?: string } }, lifetime: AccountLifetime) => {
    const receipt = await accountWrite(`/threads/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ ...message, role: 'user' }) }, lifetime, validateSentBotMessage);
    if (receipt.threadId !== id || receipt.clientNonce !== message.clientNonce || receipt.kind !== message.kind || receipt.content !== message.content) throw new Error('server_contract_violation:bot_message_operation');
    return receipt;
  },
  uploadFile: (file: File, lifetime = accountLifecycle.current()) => accountWrite<FileDto>('/files', { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name), 'X-File-Mime': file.type || 'application/octet-stream' } }, lifetime, validateFileDto),
  deleteFile: (id: string, lifetime = accountLifecycle.current()) => accountWrite<{ deleted: true }>(`/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, lifetime),
  react: (messageId: string, reaction: string) => accountWrite<{ messageId: string; reaction: string; active: boolean }>(`/messages/${encodeURIComponent(messageId)}/reactions`, { method: 'POST', body: JSON.stringify({ reaction }) }, accountLifecycle.current()),
  approvals: (id: string) => request<ApprovalDto>(`/approvals/${encodeURIComponent(id)}`, {}, validateApprovalDto),
  resolveApproval: (id: string, approved: boolean, resolution?: string) => accountWrite(`/approvals/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify({ approved, resolution }) }, accountLifecycle.current(), validateApprovalDto),
};
