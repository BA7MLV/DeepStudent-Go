export type EditorDraftKind = 'course-chat' | 'handout';
type TextBlock = { type: 'lead' | 'para' | 'h2' | 'note'; text: string };
export type DraftBlock = TextBlock | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; caption?: string; header: string[]; rows: string[][] }
  | { type: 'figure'; ts: number; caption?: string };
export type EditorDraftContent = { text: string } | { fileId: string; baseline: string; block: DraftBlock };
export type EditorDraft = { revision: string | null; content: EditorDraftContent | null };
export type EditorDraftWrite = { operationId: string; expected: string | null; content: EditorDraftContent | null };
export const EDITOR_DRAFT_LIMIT = 64 * 1024;
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): value is string => typeof value === 'string' && value.length <= 32_000;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 500 && value.every(str);
const exact = (value: Record<string, unknown>, ...keys: string[]) => Object.keys(value).every(key => keys.includes(key));

export function validEditorDraftKey(kind: string, key: string): kind is EditorDraftKind {
  if (kind === 'course-chat') return /^[1-9]\d{0,14}$/.test(key);
  return kind === 'handout' && /^[1-9]\d{0,14}:(?:sum|h\d{1,6}|s\d{1,6}b\d{1,6})$/.test(key);
}

function validBlock(value: unknown): value is DraftBlock {
  if (!object(value)) return false;
  switch (value.type) {
    case 'lead': case 'para': case 'h2': case 'note': return exact(value, 'type', 'text') && str(value.text);
    case 'list': return exact(value, 'type', 'ordered', 'items') && typeof value.ordered === 'boolean' && strings(value.items);
    case 'figure': return exact(value, 'type', 'ts', 'caption') && typeof value.ts === 'number' && Number.isFinite(value.ts) && (value.caption === undefined || str(value.caption));
    case 'table': return exact(value, 'type', 'caption', 'header', 'rows') && (value.caption === undefined || str(value.caption))
      && strings(value.header) && Array.isArray(value.rows) && value.rows.length <= 500 && value.rows.every(strings);
    default: return false;
  }
}

export function validEditorDraftContent(kind: EditorDraftKind, value: unknown): value is EditorDraftContent | null {
  if (value === null) return true;
  if (!object(value)) return false;
  const valid = kind === 'course-chat' ? exact(value, 'text') && str(value.text) && !!value.text.trim()
    : exact(value, 'fileId', 'baseline', 'block') && id(value.fileId) && typeof value.baseline === 'string' && /^[a-f0-9]{64}$/.test(value.baseline) && validBlock(value.block);
  return valid && new TextEncoder().encode(JSON.stringify(value)).byteLength <= EDITOR_DRAFT_LIMIT;
}

export function parseEditorDraftWrite(kind: EditorDraftKind, input: unknown): EditorDraftWrite {
  if (!object(input) || !exact(input, 'operationId', 'expected', 'content') || !id(input.operationId)
    || (input.expected !== null && !id(input.expected)) || !validEditorDraftContent(kind, input.content)) throw new Error('invalid_editor_draft');
  return { operationId: input.operationId, expected: input.expected, content: input.content };
}

export function parseEditorDraft(kind: EditorDraftKind, input: unknown): EditorDraft {
  if (!object(input) || !exact(input, 'revision', 'content') || (input.revision !== null && !id(input.revision))
    || !validEditorDraftContent(kind, input.content) || (input.revision === null && input.content !== null)) throw new Error('protocol_editor_draft_invalid');
  return { revision: input.revision, content: input.content };
}

export function parseEditorDraftReceipt(input: unknown): { status: 'missing' } | { status: 'confirmed'; epoch: string; revision: string } {
  if (object(input)) {
    if (input.status === 'missing') return { status: 'missing' };
    if (input.status === 'confirmed' && id(input.epoch) && id(input.revision)) return { status: 'confirmed', epoch: input.epoch, revision: input.revision };
  }
  throw new Error('protocol_editor_draft_receipt_mismatch');
}

export function parseEditorDraftArchive(input: unknown) {
  if (!object(input) || input.format !== 'wangke-editor-drafts-v1' || !Array.isArray(input.originals) || input.originals.length > 1000) throw new Error('protocol_editor_draft_archive_invalid');
  const originals = input.originals.map(item => {
    if (!object(item) || typeof item.kind !== 'string' || typeof item.target !== 'string' || !validEditorDraftKey(item.kind, item.target)) throw new Error('protocol_editor_draft_archive_invalid');
    const draft = parseEditorDraft(item.kind, { revision: item.revision, content: item.content });
    if (!draft.content) throw new Error('protocol_editor_draft_archive_invalid');
    return { kind: item.kind, target: item.target, ...draft };
  });
  return { format: input.format, originals };
}
