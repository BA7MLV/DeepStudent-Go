import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { rotateRestoredGeneration } from './lib/release-generation.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wangke-api-'));
process.env.DATA_DIR = dir;
process.env.BOOTSTRAP_SECRET_FILE = path.join(dir, 'config/bootstrap-secret');
process.env.NODE_ENV = 'test';
delete process.env.BOOTSTRAP_TTL_MS;
delete process.env.MODEL_API_KEY;
const { buildServer } = await import('../apps/api/src/server.ts');
const app = buildServer({ dbPath: path.join(dir, 'db/wangke.sqlite') });
try {
  const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
  assert.equal(health.statusCode, 200);
  const status = await app.inject({ method: 'GET', url: '/api/v1/bootstrap/status' });
  assert.equal(status.json().initialized, false);
  assert.equal(status.json().bootstrapAvailable, true);
  const expiresAt = Date.parse(status.json().expiresAt);
  const remainingMs = expiresAt - Date.now();
  assert.ok(remainingMs > 24 * 60 * 60 * 1000 - 60_000 && remainingMs <= 24 * 60 * 60 * 1000, 'bootstrap secret defaults to 24 hours');
  const secret = fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim();
  const realNow = Date.now;
  try {
    Date.now = () => expiresAt;
    const expired = await app.inject({ method: 'GET', url: '/api/v1/bootstrap/status' });
    assert.equal(expired.json().bootstrapAvailable, false);
    assert.equal(expired.json().expiresAt, null);
    const rejected = await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': secret }, payload: { adminPassword: 'a-secure-test-password' } });
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.json().error, 'invalid_or_expired_bootstrap_secret');
  } finally {
    Date.now = realNow;
  }
  const initialized = await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': secret }, payload: { adminPassword: 'a-secure-test-password' } });
  assert.equal(initialized.statusCode, 201);
  const repeatedInitialize = await app.inject({ method: 'POST', url: '/api/v1/bootstrap/initialize', headers: { 'x-bootstrap-secret': secret }, payload: { adminPassword: 'a-secure-test-password' } });
  assert.equal(repeatedInitialize.statusCode, 410);
  const db = new Database(path.join(dir, 'db/wangke.sqlite'), { readonly: true });
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  assert.match(db.prepare('SELECT password_hash FROM password_credentials').get().password_hash, /^\$argon2id\$/);
  db.close();
  assert.equal(fs.existsSync(process.env.BOOTSTRAP_SECRET_FILE), false);
  const closed = await app.inject({ method: 'GET', url: '/api/v1/bootstrap/status' });
  assert.equal(closed.json().initialized, true);
  assert.equal(closed.json().bootstrapAvailable, false);
  assert.equal(closed.json().expiresAt, null);
  const unauthorized = await app.inject({ method: 'GET', url: '/api/v1/threads' });
  assert.equal(unauthorized.statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password: 'a-secure-test-password' } });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers['set-cookie'].split(';')[0];
  const commandHeaders = { cookie, 'x-wangke-data-epoch': login.json().epoch };
  const session = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
  assert.equal(session.json().authenticated, true);
  const cookieBoundary = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie: `ignored=x=y; ${cookie}; malformed=%E0%A4%A` } });
  assert.equal(cookieBoundary.json().authenticated, true);
  const originDenied = await app.inject({ method: 'POST', url: '/api/v1/threads', headers: { cookie, origin: 'https://evil.example' }, payload: { mode: 'chat' } });
  assert.equal(originDenied.statusCode, 403);
  for (const headers of [{ cookie }, { ...commandHeaders, 'x-wangke-data-epoch': 'stale-generation' }]) {
    const rejected = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { mode: 'chat', title: 'Not written' } });
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().error, 'records_generation_changed');
  }
  const threadResponse = await app.inject({ method: 'POST', url: '/api/v1/threads', headers: commandHeaders, payload: { mode: 'chat', title: 'Test' } });
  assert.equal(threadResponse.statusCode, 201);
  const thread = threadResponse.json();
  const messagePayload = { clientNonce: 'nonce-1', kind: 'text', content: 'hello' };
  for (const headers of [{ cookie }, { ...commandHeaders, 'x-wangke-data-epoch': 'stale-generation' }]) {
    const rejected = await app.inject({ method: 'POST', url: `/api/v1/threads/${thread.id}/messages`, headers, payload: messagePayload });
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().error, 'records_generation_changed');
  }
  const message = await app.inject({ method: 'POST', url: `/api/v1/threads/${thread.id}/messages`, headers: commandHeaders, payload: messagePayload });
  assert.equal(message.statusCode, 201);
  assert.equal(message.json().seq, 1);
  assert.equal(message.json().role, 'user');
  assert.equal(message.json().deduplicated, false);
  const forgedRole = await app.inject({ method: 'POST', url: `/api/v1/threads/${thread.id}/messages`, headers: commandHeaders, payload: { clientNonce: 'nonce-forged', role: 'assistant', content: 'nope' } });
  assert.equal(forgedRole.statusCode, 400);
  const invalidKind = await app.inject({ method: 'POST', url: `/api/v1/threads/${thread.id}/messages`, headers: commandHeaders, payload: { clientNonce: 'nonce-kind', kind: 'not-a-kind', content: 'nope' } });
  assert.equal(invalidKind.statusCode, 400);
  const duplicate = await app.inject({ method: 'POST', url: `/api/v1/threads/${thread.id}/messages`, headers: commandHeaders, payload: messagePayload });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().deduplicated, true);
  const snapshot = await app.inject({ method: 'GET', url: `/api/v1/threads/${thread.id}/snapshot`, headers: { cookie } });
  assert.equal(snapshot.statusCode, 200);
  assert.equal(snapshot.json().messages[0].id, message.json().id);
  assert.equal(snapshot.json().eventCursor, 1);
  // Durable replay/cursor validation is exercised over generated watchBot in
  // test-bot-sync; removed transports must actually be absent, not deprecated.
  for (const suffix of ['events', 'stream']) assert.equal((await app.inject({ method: 'GET', url: `/api/v1/threads/${thread.id}/${suffix}`, headers: { cookie } })).statusCode, 404);
  const missingThread = await app.inject({ method: 'GET', url: `/api/v1/threads/${crypto.randomUUID()}`, headers: { cookie } });
  assert.equal(missingThread.statusCode, 404);
  const run = await app.inject({ method: 'POST', url: '/api/v1/runs', headers: commandHeaders, payload: { threadId: thread.id } });
  assert.equal(run.statusCode, 201);
  const cancelled = await app.inject({ method: 'POST', url: `/api/v1/runs/${run.json().id}/cancel`, headers: commandHeaders });
  assert.equal(cancelled.json().status, 'cancelled');
  const botThreadResponse = await app.inject({ method: 'POST', url: '/api/v1/threads', headers: commandHeaders, payload: { mode: 'bot', title: 'Bot' } });
  const botThread = botThreadResponse.json();
  const draftUrl = `/api/v1/threads/${botThread.id}/text-draft`;
  const draftOriginal = { operationId: crypto.randomUUID(), expected: null, text: '  private text, not a message\n' };
  const putDraft = (headers, payload = draftOriginal) => app.inject({ method: 'PUT', url: draftUrl, headers, payload });
  assert.equal((await app.inject({ url: draftUrl })).statusCode, 401);
  assert.equal((await putDraft({ ...commandHeaders, origin: 'https://other.example' })).statusCode, 403);
  const missingDraftEpoch = await putDraft({ cookie });
  assert.equal(missingDraftEpoch.statusCode, 409);
  assert.equal(missingDraftEpoch.json().error, 'records_generation_changed');
  assert.deepEqual((await app.inject({ url: draftUrl, headers: { cookie } })).json(), { text: null, revision: null });
  const draftSaved = await putDraft(commandHeaders);
  assert.equal(draftSaved.statusCode, 200, draftSaved.body);
  assert.deepEqual(draftSaved.json(), { revision: draftOriginal.operationId });
  assert.deepEqual((await putDraft(commandHeaders)).json(), draftSaved.json());
  assert.equal((await putDraft(commandHeaders, { ...draftOriginal, text: 'different payload' })).json().error, 'operation_id_conflict');
  assert.equal((await putDraft(commandHeaders, { ...draftOriginal, operationId: crypto.randomUUID() })).json().error, 'bot_text_draft_conflict');
  const privateDraft = await app.inject({ url: draftUrl, headers: { cookie } });
  assert.equal(privateDraft.headers['cache-control'], 'private, no-store');
  assert.deepEqual(privateDraft.json(), { text: draftOriginal.text, revision: draftOriginal.operationId });
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/threads/${botThread.id}`, headers: commandHeaders })).json().error, 'bot_text_draft_exists');
  // 未配置模型时可预期的拒收:稳定的 4xx + 稳定错误码,而不是 500 或"先接受再失败"。
  const botMessage = await app.inject({ method: 'POST', url: `/api/v1/threads/${botThread.id}/messages`, headers: commandHeaders, payload: { clientNonce: 'bot-nonce', kind: 'text', content: 'hello bot' } });
  assert.equal(botMessage.statusCode, 400);
  assert.equal(botMessage.json().error, 'model_not_configured');
  assert.equal(botMessage.json().status, 400);
  const botDb = new Database(path.join(dir, 'db/wangke.sqlite'), { readonly: true });
  assert.equal(botDb.prepare('SELECT COUNT(*) AS count FROM messages WHERE thread_id=?').get(botThread.id).count, 0, 'rejected admission leaves no message behind');
  assert.equal(botDb.prepare('SELECT COUNT(*) AS count FROM runs WHERE thread_id=?').get(botThread.id).count, 0, 'rejected admission creates no durable run');
  botDb.close();
  // 配置缺失是持久状态:同一个 nonce 重试仍然是被拒收,而不是被当成"已受理"去重。
  const retried = await app.inject({ method: 'POST', url: `/api/v1/threads/${botThread.id}/messages`, headers: commandHeaders, payload: { clientNonce: 'bot-nonce', kind: 'text', content: 'hello bot' } });
  assert.equal(retried.statusCode, 400);
  assert.equal(retried.json().error, 'model_not_configured');
  const agents = await app.inject({ method: 'GET', url: '/api/v1/agents', headers: { cookie } });
  assert.equal(agents.statusCode, 200);
  assert.equal(agents.json().agents.length, 1);
  const defaultAgent = agents.json().agents[0];
  assert.equal(defaultAgent.name, 'DeepStudent Go', 'new accounts use the current product name');
  const brandingDb = new Database(path.join(dir, 'db/wangke.sqlite'));
  const originalPrompt = brandingDb.prepare('SELECT system_prompt FROM agent_profiles WHERE id=?').get(defaultAgent.id).system_prompt;
  try {
    brandingDb.prepare('UPDATE agent_profiles SET name=?, system_prompt=? WHERE id=?').run('Wangke Bot', 'Keep my existing instructions.', defaultAgent.id);
    for (let i = 0; i < 2; i++) {
      const legacyAgents = await app.inject({ method: 'GET', url: '/api/v1/agents', headers: { cookie } });
      assert.equal(legacyAgents.statusCode, 200);
      assert.deepEqual(legacyAgents.json().agents.map(({ id, name }) => ({ id, name })), [{ id: defaultAgent.id, name: 'Wangke Bot' }], 'reuse the legacy default without duplicating or renaming it');
    }
    assert.equal(brandingDb.prepare('SELECT system_prompt FROM agent_profiles WHERE id=?').get(defaultAgent.id).system_prompt, 'Keep my existing instructions.');
  } finally {
    brandingDb.prepare('UPDATE agent_profiles SET name=?, system_prompt=? WHERE id=?').run(defaultAgent.name, originalPrompt, defaultAgent.id);
    brandingDb.close();
  }
  // 管理配置接口不属于准入门控:多 Agent 会话仍然可以创建、加入参与者。
  const specialist = await app.inject({ method: 'POST', url: '/api/v1/agents', headers: commandHeaders, payload: { name: '课程研究员', role: '检索协作', systemPrompt: '只提供课程范围内的安全建议。' } });
  assert.equal(specialist.statusCode, 201);
  const joined = await app.inject({ method: 'POST', url: `/api/v1/threads/${botThread.id}/participants`, headers: commandHeaders, payload: { agentId: specialist.json().id } });
  assert.equal(joined.statusCode, 200);
  const mentioned = await app.inject({ method: 'POST', url: `/api/v1/threads/${botThread.id}/messages`, headers: commandHeaders, payload: { clientNonce: 'mention-nonce', kind: 'text', content: '@课程研究员 请协作总结。' } });
  assert.equal(mentioned.statusCode, 400);
  assert.equal(mentioned.json().error, 'model_not_configured');
  // 准入被拒的消息不进会话历史,也不产生 @ 提及。
  const mentionDb = new Database(path.join(dir, 'db/wangke.sqlite'), { readonly: true });
  assert.equal(mentionDb.prepare('SELECT COUNT(*) AS count FROM message_mentions WHERE agent_id=? AND created_at>=?').get(specialist.json().id, new Date(Date.now() - 60_000).toISOString()).count, 0);
  mentionDb.close();
  // 反应接口只依赖一条已存在的消息,用一个对话消息代替 Bot 消息验证。
  const reaction = await app.inject({ method: 'POST', url: `/api/v1/messages/${message.json().id}/reactions`, headers: commandHeaders, payload: { reaction: '👍' } });
  assert.equal(reaction.json().active, true);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/messages/${message.json().id}/reactions`, headers: { cookie } })).json().reactions[0].count, 1);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/messages/${message.json().id}/reactions`, headers: commandHeaders, payload: { reaction: '👍' } })).json().active, false);
  const approvalDb = new Database(path.join(dir, 'db/wangke.sqlite'));
  const approvalId = crypto.randomUUID(); const approvalMessageId = crypto.randomUUID(); const approvalRunId = crypto.randomUUID(); const approvalTimestamp = new Date().toISOString();
  const approvalSeq = approvalDb.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM messages WHERE thread_id=?').get(botThread.id).seq;
  approvalDb.prepare('INSERT INTO messages(id,thread_id,client_nonce,seq,role,kind,content,created_at) VALUES(?,?,?,?,?,?,?,?)').run(approvalMessageId, botThread.id, `approval-test-${approvalId}`, approvalSeq, 'assistant', 'approval', '需要批准测试操作', approvalTimestamp);
  approvalDb.prepare('INSERT INTO approvals(id,thread_id,message_id,status,created_at) VALUES(?,?,?,?,?)').run(approvalId, botThread.id, approvalMessageId, 'pending', approvalTimestamp);
  approvalDb.prepare('INSERT INTO runs(id,thread_id,mode,status,created_at,started_at) VALUES(?,?,?,?,?,?)').run(approvalRunId, botThread.id, 'bot', 'waiting_user', approvalTimestamp, approvalTimestamp);
  approvalDb.close();
  const resolvedApproval = await app.inject({ method: 'POST', url: `/api/v1/approvals/${approvalId}/resolve`, headers: commandHeaders, payload: { approved: true, resolution: '测试批准' } });
  assert.equal(resolvedApproval.statusCode, 200);
  assert.equal(resolvedApproval.json().status, 'approved');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/approvals/${approvalId}`, headers: { cookie } })).json().status, 'approved');
  const chatOnly = await app.inject({ method: 'POST', url: '/api/v1/threads', headers: commandHeaders, payload: { mode: 'chat' } });
  await app.inject({ method: 'POST', url: `/api/v1/threads/${chatOnly.json().id}/messages`, headers: commandHeaders, payload: { clientNonce: 'chat-only', content: 'no worker' } });
  const chatDb = new Database(path.join(dir, 'db/wangke.sqlite'), { readonly: true });
  assert.equal(chatDb.prepare('SELECT COUNT(*) AS count FROM runs WHERE thread_id=?').get(chatOnly.json().id).count, 0);
  chatDb.close();
  const pairing = await app.inject({ method: 'POST', url: '/api/v1/pairing/create', headers: { cookie }, payload: { deviceName: 'Test device' } });
  assert.equal(pairing.statusCode, 201);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/pairing/${pairing.json().code}` })).json().status, 'pending');
  const approved = await app.inject({ method: 'POST', url: `/api/v1/pairing/${pairing.json().code}/approve`, headers: { cookie }, payload: { deviceName: 'Approved device' } });
  assert.equal(approved.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/pairing/${pairing.json().code}` })).json().status, 'approved');
  const exchanged = await app.inject({ method: 'POST', url: `/api/v1/pairing/${pairing.json().code}/exchange`, payload: { deviceName: 'Paired browser' } });
  assert.equal(exchanged.statusCode, 200);
  const bearer = `Bearer ${exchanged.json().token}`;
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/threads', headers: { authorization: bearer } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/pairing/${pairing.json().code}/exchange` })).statusCode, 403);
  const revoked = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { authorization: bearer } });
  assert.equal(revoked.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/threads', headers: { authorization: bearer } })).statusCode, 401);
  const fileWriteHeaders = { cookie, 'x-wangke-data-epoch': login.json().epoch };
  const upload = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...fileWriteHeaders, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('notes.txt'), 'x-file-mime': 'text/plain' }, payload: Buffer.from('private file') });
  assert.equal(upload.statusCode, 201);
  const uploadedFile = upload.json();
  assert.equal(uploadedFile.sizeBytes, 12);
  const fileConfig = await app.inject({ method: 'GET', url: '/api/v1/files/config' });
  assert.equal(fileConfig.json().maxFileBytes, 512 * 1024 * 1024);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/files/${uploadedFile.id}` })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/files', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/octet-stream' }, payload: Buffer.from('forged') })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...fileWriteHeaders, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('../escape.txt') }, payload: Buffer.from('invalid') })).statusCode, 400);
  const download = await app.inject({ method: 'GET', url: `/api/v1/files/${uploadedFile.id}`, headers: { cookie } });
  assert.equal(download.statusCode, 200);
  assert.equal(download.body, 'private file');
  const attachment = await app.inject({ method: 'POST', url: `/api/v1/threads/${botThread.id}/messages`, headers: commandHeaders, payload: { clientNonce: 'file-nonce', kind: 'attachment', content: JSON.stringify({ fileId: uploadedFile.id }) } });
  assert.equal(attachment.statusCode, 400);
  assert.equal(attachment.json().error, 'model_not_configured', 'attachment messages share the same admission policy');
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/files/${uploadedFile.id}`, headers: fileWriteHeaders })).statusCode, 200);
  const passkeyConfig = await app.inject({ method: 'POST', url: '/api/v1/auth/passkey/login/options' });
  assert.equal(passkeyConfig.statusCode, 503);
  const currentGeneration = crypto.randomUUID();
  const writer = new Database(path.join(dir, 'db/wangke.sqlite'));
  try {
    const foreignOwner = crypto.randomUUID(), foreignThread = crypto.randomUUID(), createdAt = new Date().toISOString();
    writer.transaction(() => {
      writer.prepare('INSERT INTO users(id,name,created_at) VALUES(?,?,?)').run(foreignOwner, 'Second account', createdAt);
      writer.prepare("INSERT INTO threads(id,owner_id,mode,created_at,updated_at) VALUES(?,?,'bot',?,?)").run(foreignThread, foreignOwner, createdAt, createdAt);
      writer.prepare('INSERT INTO bot_text_drafts(thread_id,revision,text) VALUES(?,?,?)').run(foreignThread, crypto.randomUUID(), 'Other account');
    })();
    const foreignUrl = `/api/v1/threads/${foreignThread}/text-draft`;
    const forbiddenRead = await app.inject({ url: foreignUrl, headers: { cookie } });
    assert.equal(forbiddenRead.statusCode, 404);
    assert.equal((await app.inject({ method: 'PUT', url: foreignUrl, headers: commandHeaders, payload: draftOriginal })).statusCode, 404);
    assert.equal(rotateRestoredGeneration(writer, currentGeneration), currentGeneration);
    const counts = writer.prepare('SELECT (SELECT COUNT(*) FROM threads) AS threads,(SELECT COUNT(*) FROM messages) AS messages,(SELECT COUNT(*) FROM runs) AS runs');
    const beforeStaleWrites = counts.get();
    assert.equal((await app.inject({ url: '/api/v1/auth/session', headers: { cookie } })).json().epoch, currentGeneration);
    assert.equal((await app.inject({ url: `/api/v1/threads/${botThread.id}/snapshot`, headers: { cookie } })).statusCode, 200);
    const draftRows = () => writer.prepare('SELECT * FROM bot_text_drafts').all();
    const draftsBefore = draftRows();
    const receiptRows = () => writer.prepare('SELECT * FROM client_commands ORDER BY owner_id,operation_id').all();
    const receiptsBefore = receiptRows();
    const readConversation = () => Object.fromEntries(['threads', 'thread_participants', 'message_reactions', 'message_events', 'approvals', 'runs'].map(table => [table, writer.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    const beforeConversation = readConversation();
    for (const [method, url, payload] of [
      ['PATCH', `/api/v1/threads/${botThread.id}`, { title: 'stale title', archived: true }],
      ['DELETE', `/api/v1/threads/${chatOnly.json().id}`],
      ['POST', `/api/v1/threads/${botThread.id}/participants`, { agentId: specialist.json().id }],
      ['DELETE', `/api/v1/threads/${botThread.id}/participants/${specialist.json().id}`],
      ['POST', `/api/v1/threads/${botThread.id}/stop`],
      ['POST', `/api/v1/messages/${message.json().id}/reactions`, { reaction: '👍' }],
      ['POST', `/api/v1/approvals/${approvalId}/resolve`, { approved: true }],
      ['POST', '/api/v1/runs', { threadId: thread.id }],
      ['POST', `/api/v1/runs/${approvalRunId}/cancel`],
    ]) {
      for (const headers of [{ cookie }, commandHeaders]) {
        const blocked = await app.inject({ method, url, headers, payload });
        assert.equal(blocked.statusCode, 409, `${method} ${url}`);
        assert.equal(blocked.json().error, 'records_generation_changed');
      }
    }
    assert.deepEqual(readConversation(), beforeConversation);
    const staleDraft = await putDraft(commandHeaders); // Even a matching original receipt is write-fenced.
    assert.equal(staleDraft.statusCode, 409);
    assert.equal(staleDraft.json().error, 'records_generation_changed');
    const draftReceipt = await app.inject({ url: `/api/v1/cloud/original-receipts/${draftOriginal.operationId}?kind=command`, headers: { cookie } });
    assert.deepEqual(draftReceipt.json(), { status: 'confirmed' });
    assert.deepEqual(draftRows(), draftsBefore);
    assert.deepEqual(receiptRows(), receiptsBefore);
    for (const [url, payload] of [
      ['/api/v1/threads', { mode: 'bot', title: 'stale draft' }],
      [`/api/v1/threads/${botThread.id}/messages`, { clientNonce: 'stale-bot-message', content: 'stale draft' }],
      [`/api/v1/threads/${thread.id}/messages`, messagePayload],
    ]) {
      const stale = await app.inject({ method: 'POST', url, headers: commandHeaders, payload });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().error, 'records_generation_changed');
    }
    assert.deepEqual(counts.get(), beforeStaleWrites, 'thread creation and message admission with the original epoch write no rows, even for an existing nonce');
  } finally {
    writer.close();
  }
  const freshLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/password/login', payload: { password: 'a-secure-test-password' } });
  assert.equal(freshLogin.statusCode, 200);
  assert.equal(freshLogin.json().epoch, currentGeneration);
  const freshHeaders = { cookie: freshLogin.headers['set-cookie'].split(';')[0], 'x-wangke-data-epoch': freshLogin.json().epoch };
  const freshRename = await app.inject({ method: 'PATCH', url: `/api/v1/threads/${botThread.id}`, headers: freshHeaders, payload: { title: 'fresh title' } });
  assert.equal(freshRename.json().title, 'fresh title');
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/threads/${botThread.id}/participants/${specialist.json().id}`, headers: freshHeaders })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/threads/${chatOnly.json().id}`, headers: freshHeaders })).statusCode, 200);
  const removedDraft = { operationId: crypto.randomUUID(), expected: draftOriginal.operationId, text: null };
  assert.deepEqual((await putDraft(freshHeaders, removedDraft)).json(), { revision: removedDraft.operationId });
  assert.equal((await putDraft(freshHeaders, { ...draftOriginal, operationId: crypto.randomUUID() })).json().error, 'bot_text_draft_conflict', 'deletion must not reopen the empty original revision');
  const freshThread = await app.inject({ method: 'POST', url: '/api/v1/threads', headers: freshHeaders, payload: { mode: 'chat' } });
  assert.equal(freshThread.statusCode, 201);
  const freshMessage = await app.inject({ method: 'POST', url: `/api/v1/threads/${freshThread.json().id}/messages`, headers: freshHeaders, payload: { clientNonce: 'fresh-message', content: 'confirmed after login' } });
  assert.equal(freshMessage.statusCode, 201);
  const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } });
  assert.equal(logout.statusCode, 200);
  const afterLogout = await app.inject({ method: 'GET', url: '/api/v1/threads', headers: { cookie } });
  assert.equal(afterLogout.statusCode, 401);
  console.log('API health/bootstrap/auth/message/run tests passed');
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
