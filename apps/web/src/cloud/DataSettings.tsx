import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { useTranslation } from 'react-i18next';
import { cloud, cloudRequest } from './state';
import { clearCloudLocalData, flushCloud, resolveCloudConflict, stopCloud, useCloudSync } from './sync';
import { serverClient } from '../api/serverClient';
import { SectionCard, confirmDialog, promptDialog, toast } from '../ui';
import { SettingRow } from '../components/settings/controls';
import ArchivedSessionsCard from '../components/settings/ArchivedSessionsCard';
import { logoutCloud } from './logout';
import { announceSessionEnded } from './session-boundary';
import ServerStorageCard from './ServerStorageCard';
import { useResourceCommands } from '../client/resource-commands';
import { OriginalReceiptLookup } from './OriginalReceiptLookup';
import { FileUploadSessions } from './FileUploadSessions';
const ResourceRecovery = lazy(() => import('./ResourceRecovery'));
const ConflictRecovery = lazy(() => import('./ConflictRecovery'));

/**
 * 设置 → 数据（云端）。
 *
 * 只放当前账号的服务器存储、保存与同步状态、已归档会话、登录凭据，最后是退出与重置。
 * Bot 权限、消息渠道、任务各回各的模块，不再全部堆在这一屏。
 *
 * 处理逻辑：
 *   - 每个操作各自持有忙碌态，点「立即同步」不会把 Passkey 按钮一起灰掉；
 *   - 结果用 toast 报告，不在页面底部堆一行越积越旧的状态文字；
 *   - 退出不会主动提交尚未确认的改动，也不会删除本机原稿；
 *   - 重置：先确认、再验密码，服务器清空成功后才清本机缓存，失败时本机数据原样保留。
 */
export default function DataSettings() {
  const { t } = useTranslation(['settings', 'common']);
  const syncError = useCloudSync(s => s.error);
  const degradedSince = useCloudSync(s => s.degradedSince);
  const pending = useCloudSync(s => s.pending);
  const learningConflicts = useCloudSync(s => s.conflicts);
  const [busy, setBusy] = useState<string | null>(null);
  const [saveDetailsOpen, setSaveDetailsOpen] = useState(false);
  const resourceIssues = useResourceCommands(state => state.issues);
  const [passkeys, setPasskeys] = useState<Array<{ id: string; createdAt: string }>>([]);

  const loadPasskeys = useCallback(async () => {
    const result = await cloudRequest<{ passkeys: typeof passkeys }>('/passkeys');
    setPasskeys(result.passkeys);
  }, []);
  useEffect(() => { void loadPasskeys().catch(() => {}); }, [loadPasskeys]);

  const run = async (key: string, action: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    try { await action(); if (success) toast.success(success); }
    catch (e) { toast.error((e as Error).message); }
    finally { setBusy(null); }
  };

  const conflict = learningConflicts > 0 || syncError.includes('冲突');
  // Settings is where the user asked to look, so degradation is shown as-is here.
  const syncLabel = conflict ? '有冲突' : syncError ? '同步失败' : degradedSince ? '连接中断，正在自动重试' : pending ? `${pending} 项待同步` : '已同步';

  const addPasskey = () => run('passkey', async () => {
    if (!browserSupportsWebAuthn()) throw new Error('这个浏览器不支持 Passkey');
    await serverClient.passkeyRegisterVerify(await startRegistration({ optionsJSON: await serverClient.passkeyRegisterOptions() }));
    await loadPasskeys();
  }, 'Passkey 已添加');

  const removePasskey = (id: string) => run(`passkey:${id}`, async () => {
    if (!await confirmDialog({ headline: '移除这枚 Passkey？', confirmText: '移除', danger: true })) return;
    await cloudRequest(`/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadPasskeys();
  });

  const logout = () => run('logout', () => logoutCloud().catch(() => {
    if (cloud.enabled) throw new Error(t('account.logoutUnconfirmed', { ns: 'common' }));
  }));

  const reset = () => run('reset', async () => {
    if (!await confirmDialog({
      headline: '重置云端数据？',
      description: '课程、学习记录、聊天、文件、模型配置、Bot 项目、任务和 Passkey 都会删除，且无法恢复。',
      confirmText: '继续',
      danger: true,
    })) return;
    const password = await promptDialog({
      headline: '输入访问密码',
      placeholder: '访问密码',
      inputType: 'password',
      trim: false,
      confirmText: '重置',
      validate: (value) => (value ? null : '请输入访问密码'),
    });
    if (password === null) return;
    const result = await serverClient.resetAccount(password);
    announceSessionEnded();
    document.documentElement.style.display = 'none';
    try { await clearCloudLocalData(); }
    finally {
      location.hash = `/setup?secret=${encodeURIComponent(result.bootstrapSecret)}`;
      stopCloud();
    }
  });

  return (
    <>
      <ServerStorageCard />
      <FileUploadSessions />
      {resourceIssues.length ? <SectionCard title={t('browserStorage.resource.currentTitle')} testId="resource-save-status">
        <p className="text-sm">{t('browserStorage.resource.currentHint')}</p>
        <Button size="sm" variant="secondary" aria-expanded={saveDetailsOpen} onPress={() => setSaveDetailsOpen(value => !value)}>
          {saveDetailsOpen ? '关闭保存详情' : '查看保存详情'}
        </Button>
        {saveDetailsOpen ? <Suspense fallback={<p role="status">正在加载保存详情…</p>}><ResourceRecovery currentOnly /></Suspense> : null}
      </SectionCard> : null}
      <SectionCard title="同步" testId="cloud-sync-card">
        <SettingRow label="状态">
          <span className={`text-sm ${syncError ? 'text-danger' : 'text-muted'}`} role="status">{syncLabel}</span>
          <Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void run('sync', flushCloud, '已同步')}>立即同步</Button>
        </SettingRow>
        {pending > 0 && (
          <div className="flex flex-col gap-3">
            <SettingRow label="冲突">
            <Button size="sm" variant="secondary" isDisabled={busy !== null}
              onPress={() => void run('conflict', resolveCloudConflict, '原稿已导出，未改变服务器资料')}>导出冲突原稿</Button>
          </SettingRow>
          <Suspense fallback={<p role="status">正在加载冲突处理…</p>}><ConflictRecovery /></Suspense>
          </div>
          )}
      </SectionCard>

      <ArchivedSessionsCard />

      <SectionCard title={t('browserStorage.title')} testId="browser-storage-card">
        <SettingRow label={t('browserStorage.drafts')}>
          <Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void run('drafts', async () => {
            const { downloadBrowserDraftArchive } = await import('./browser-storage');
            await downloadBrowserDraftArchive();
          })}>{t('browserStorage.download')}</Button>
        </SettingRow>
        <p className="text-sm text-muted">{t('browserStorage.draftHint')}</p>
        <Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void run('editor-drafts', async () => {
          const { downloadEditorDraftArchive } = await import('./editor-draft-export');
          await downloadEditorDraftArchive();
        })}>{t('editorDraft.export', { ns: 'common' })}</Button>
        <OriginalReceiptLookup />
        <SettingRow label={t('browserStorage.cache')}>
          <Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void run('cache', async () => {
            const { clearRebuildableBrowserCaches } = await import('./browser-storage');
            await clearRebuildableBrowserCaches();
          }, t('browserStorage.cleared'))}>{t('browserStorage.clear')}</Button>
        </SettingRow>
      </SectionCard>

      <SectionCard title="Passkey" testId="cloud-passkeys"
        actions={<Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void addPasskey()}>添加</Button>}>
        {passkeys.length === 0
          ? <p className="py-2 text-sm text-muted">没有 Passkey</p>
          : passkeys.map((p) => (
            <SettingRow key={p.id} label={new Date(p.createdAt).toLocaleString()}>
              <Button size="sm" variant="ghost" className="text-danger" isDisabled={busy !== null} onPress={() => void removePasskey(p.id)}>移除</Button>
            </SettingRow>
          ))}
      </SectionCard>

      <SectionCard title="账号" testId="cloud-account">
        <SettingRow label="退出登录">
          <Button size="sm" variant="secondary" isDisabled={busy !== null} onPress={() => void logout()} data-testid="cloud-logout">退出</Button>
        </SettingRow>
          <SettingRow label="重置云端数据" testId="cloud-reset-card">
            <Button size="sm" variant="danger" isDisabled={busy !== null} onPress={() => void reset()} data-testid="cloud-reset-button">
              {busy === 'reset' ? '正在重置…' : '重置'}
            </Button>
          </SettingRow>
      </SectionCard>
    </>
  );
}
