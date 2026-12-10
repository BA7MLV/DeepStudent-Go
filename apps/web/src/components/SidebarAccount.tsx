import { lazy, Suspense, useState } from 'react';
import { Button, Dropdown, Label } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import { cloud } from '../cloud/state';
import { useSettings } from '../store/settings';
import { toast } from '../ui/feedback';
import { SidebarIcon } from '../ui/sidebar-icons';
import { DismissOnPageScroll, useOverlayRoom } from '../ui/overlaySurface';
import { openSettings } from './settingsDialogStore';
import './sidebar-account.css';

const ArchivedSessionsDialog = lazy(() => import('./ArchivedSessionsDialog'));

/** 头像和称呼打开账号菜单；右侧齿轮是独立的设置快捷入口。 */
export default function SidebarAccount({ settingsTestId }: { settingsTestId: string }) {
  const { t } = useTranslation('common');
  const userName = useSettings((s) => s.userName);
  const name = userName || t('account.defaultName');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  /** 账户菜单在侧栏底部：要让开输入条 / 安全区，并随页面滚动收起 */
  const room = useOverlayRoom();

  const logout = async () => {
    if (loggingOut || !cloud.enabled) return;
    setLoggingOut(true);
    try {
      const { logoutCloud } = await import('../cloud/logout');
      await logoutCloud();
    } catch {
      if (cloud.enabled) toast.error(t('account.logoutUnconfirmed'));
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="sidebar-account" data-testid="sidebar-account">
      <DismissOnPageScroll>
      <Dropdown.Root>
        <Dropdown.Trigger
          className="sidebar-account__trigger"
          aria-label={t('account.menu', { name })}
          isDisabled={loggingOut}
          aria-busy={loggingOut || undefined}
          data-testid="nav-rail-account"
        >
          <span className="sidebar-account__avatar" aria-hidden="true" data-testid="account-avatar">
            {Array.from(name)[0].toLocaleUpperCase()}
          </span>
          <span className="sidebar-account__name" data-testid="account-name">{name}</span>
        </Dropdown.Trigger>
        <Dropdown.Popover placement="top start" className="w-60 max-w-[calc(100vw-24px)] motion-reduce:animate-none" {...room}>
          <Dropdown.Menu aria-label={t('account.actions')} onAction={(key) => {
            if (key === 'settings') openSettings();
            else if (key === 'archived') setArchivedOpen(true);
            else if (key === 'logout') void logout();
          }}>
            <Dropdown.Item id="settings" textValue={t('settings')} data-testid="account-menu-settings" data-kubai-trigger>
              <SidebarIcon name="settings" /><Label>{t('settings')}</Label>
            </Dropdown.Item>
            <Dropdown.Item id="archived" textValue={t('account.archived')} data-testid="account-menu-archived" data-kubai-trigger>
              <SidebarIcon name="archive" /><Label>{t('account.archived')}</Label>
            </Dropdown.Item>
            <Dropdown.Item id="logout" textValue={t('account.logout')} data-testid="account-menu-logout" data-kubai-trigger
              isDisabled={!cloud.enabled || loggingOut}>
              <SidebarIcon name="log-out" /><Label>{t('account.logout')}</Label>
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown.Root>
      </DismissOnPageScroll>
      <Button isIconOnly variant="ghost" className="sidebar-account__settings"
        aria-label={t('settings')} data-testid={settingsTestId} data-kubai-trigger onPress={() => openSettings()}>
        <SidebarIcon name="settings" />
      </Button>
      {archivedOpen && (
        <Suspense fallback={null}>
          <ArchivedSessionsDialog onClose={() => setArchivedOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
