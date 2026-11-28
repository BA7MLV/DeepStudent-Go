import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { EDITOR_DRAFT_LIMIT, parseEditorDraft, parseEditorDraftWrite, validEditorDraftKey, type EditorDraft, type EditorDraftKind } from '@wangke/contracts/editor-drafts';
import { recordsEpoch } from '../realtime/record-projections.js';
import type { DatabaseStore } from '../storage/database.js';

/** A draft is never visible to business projections or execution inputs. */
export function registerEditorDraftRoutes(app: FastifyInstance, { store, requireAuth, checkOrigin, bad }: {
  store: DatabaseStore;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => { id: string } | null;
  checkOrigin: (request: FastifyRequest, reply: FastifyReply) => boolean;
  bad: (reply: FastifyReply, code: number, error: string) => FastifyReply;
}) {
  const route = '/api/v1/editor-drafts/:kind/:key';
  type Params = { kind: string; key: string };
  const record = (owner: string, kind: EditorDraftKind, key: string) => store.statement(`SELECT json_extract(value,'$.blob.$file') AS fileId,
    json_extract(value,'$.outlineJson') AS outline, json_extract(value,'$.sectionsJson') AS sections
    FROM cloud_records WHERE owner_id=? AND table_name=? AND record_key=? AND value IS NOT NULL`)
    .get(owner, kind === 'course-chat' ? 'chatSessions' : 'handouts', key.split(':')[0]) as { fileId: string | null; outline: string | null; sections: string | null } | undefined;
  const read = (owner: string, kind: EditorDraftKind, key: string): EditorDraft => {
    const row = store.statement('SELECT revision,content FROM editor_drafts WHERE owner_id=? AND kind=? AND target=?').get(owner, kind, key) as { revision: string; content: string | null } | undefined;
    return row ? parseEditorDraft(kind, { revision: row.revision, content: row.content === null ? null : JSON.parse(row.content) }) : { revision: null, content: null };
  };
  // Originals outlive a removed conversation or replaced document. This
  // account-only export never resolves targets or creates active drafts.
  app.get('/api/v1/editor-drafts/export', async (request, reply) => {
    const user = requireAuth(request, reply); if (!user) return;
    const originals = store.statement(`SELECT kind,target,revision,content FROM editor_drafts
      WHERE owner_id=? AND content IS NOT NULL ORDER BY kind,target`).all(user.id) as { kind: EditorDraftKind; target: string; revision: string; content: string }[];
    return { format: 'wangke-editor-drafts-v1', originals: originals.map(({ kind, target, revision, content }) => ({ kind, target,
      ...parseEditorDraft(kind, { revision, content: JSON.parse(content) }) })) };
  });
  app.get<{ Params: Params }>(route, async (request, reply) => {
    const user = requireAuth(request, reply); if (!user) return;
    const { kind, key } = request.params;
    if (!validEditorDraftKey(kind, key) || !record(user.id, kind, key)) return bad(reply, 404, 'editor_target_not_found');
    return read(user.id, kind, key);
  });
  app.get<{ Params: Params & { id: string } }>(`${route}/receipts/:id`, async (request, reply) => {
    const user = requireAuth(request, reply); if (!user) return;
    const { kind, key, id } = request.params;
    if (!validEditorDraftKey(kind, key) || !/^[a-zA-Z0-9_-]{16,100}$/.test(id)) return bad(reply, 404, 'editor_target_not_found');
    const row = store.statement(`SELECT json_extract(result,'$.epoch') AS epoch FROM client_commands
      WHERE owner_id=? AND operation_id=? AND status='completed' AND json_extract(result,'$.domain')='editor-draft-v1'
      AND json_extract(result,'$.kind')=? AND json_extract(result,'$.target')=?`).get(user.id, id, kind, key) as { epoch: string } | undefined;
    return row ? { status: 'confirmed', epoch: row.epoch, revision: id } : { status: 'missing' };
  });
  app.put<{ Params: Params }>(route, { bodyLimit: EDITOR_DRAFT_LIMIT + 512 }, async (request, reply) => {
    if (!checkOrigin(request, reply)) return;
    const user = requireAuth(request, reply); if (!user) return;
    const { kind, key } = request.params;
    if (!validEditorDraftKey(kind, key)) return bad(reply, 404, 'editor_target_not_found');
    let input;
    try { input = parseEditorDraftWrite(kind, request.body); }
    catch { return bad(reply, 400, 'invalid_editor_draft'); }
    const epoch = request.headers['x-wangke-data-epoch'];
    const { operationId, expected, content } = input;
    const outcome = store.db.transaction(() => {
      if (epoch !== recordsEpoch(store)) return 'records_generation_changed';
      const target = record(user.id, kind, key);
      if (!target) return 'editor_target_not_found';
      const digest = crypto.createHash('sha256').update(JSON.stringify(['editor-draft-v1', epoch, kind, key, expected, content])).digest('hex');
      const old = store.statement('SELECT digest,status FROM client_commands WHERE owner_id=? AND operation_id=?').get(user.id, operationId) as { digest: string; status: string } | undefined;
      if (old) return old.digest === digest && old.status === 'completed' ? { revision: operationId, content } : 'operation_id_conflict';
      if (kind === 'handout' && content && 'fileId' in content && (content.fileId !== target.fileId
        || content.baseline !== crypto.createHash('sha256').update(JSON.stringify([target.outline, target.sections])).digest('hex'))) return 'editor_baseline_changed';
      if (read(user.id, kind, key).revision !== expected) return 'editor_draft_conflict';
      if (expected === null && (store.statement('SELECT COUNT(*) AS count FROM editor_drafts WHERE owner_id=?').get(user.id) as { count: number }).count >= 1000) return 'editor_draft_limit';
      store.statement(`INSERT INTO editor_drafts(owner_id,kind,target,revision,content) VALUES(?,?,?,?,?)
        ON CONFLICT(owner_id,kind,target) DO UPDATE SET revision=excluded.revision,content=excluded.content`)
        .run(user.id, kind, key, operationId, content === null ? null : JSON.stringify(content));
      store.statement("INSERT INTO client_commands(owner_id,operation_id,digest,status,result) VALUES(?,?,?,'completed',?)")
        .run(user.id, operationId, digest, JSON.stringify({ domain: 'editor-draft-v1', kind, target: key, epoch, revision: operationId }));
      return { revision: operationId, content };
    }).immediate();
    if (typeof outcome === 'string') return bad(reply, outcome === 'editor_target_not_found' ? 404 : 409, outcome);
    return outcome;
  });
}
