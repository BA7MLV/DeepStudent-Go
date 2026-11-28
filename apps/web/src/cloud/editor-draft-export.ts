import { parseEditorDraftArchive } from '@wangke/contracts/editor-drafts';
import { request } from '../api/serverClient';
import { accountLifecycle } from '../client/account-lifecycle';
import { downloadRecoveryJson } from './recovery-export';

export async function downloadEditorDraftArchive() {
  const lifetime = accountLifecycle.current();
  if (!lifetime?.current()) throw new Error('client_account_changed');
  const archive = await request('/editor-drafts/export', { signal: lifetime.signal, cache: 'no-store' }, parseEditorDraftArchive);
  downloadRecoveryJson(JSON.stringify(archive), 'wangke-editor-drafts', lifetime);
}
