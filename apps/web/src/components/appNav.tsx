import { useLocation, useNavigate } from 'react-router-dom';
import { type NavConfig, type NavItem, workspaceRegion } from '../ui';
import { SidebarIcon } from '../ui/sidebar-icons';
import { useCourseChat } from '../store/courseChat';
import { useBotPanel } from '../store/botPanel';
import { focusChatComposer } from './chatComposerFocus';
import { useTranslation } from 'react-i18next';
import type { PluginCatalog } from '../plugins/catalog';
import { hasBoardComponents, navigationEntries } from '../plugins/layout';
import { preloadChunk, withRegionViewTransition } from '../utils/viewTransition';

/**
 * 懒加载页与导航入口的对应：换页前先热好 chunk，工作区转场落在真实首帧上，
 * 而不是加载骨架上（与 App.tsx 的 preloadOnIntent 同一套 chunk 标识）。
 */
const routeChunks: Record<string, () => Promise<unknown>> = {
  '/': () => import('../pages/CourseChat'),
  '/library': () => import('../pages/Library'),
  '/board': () => import('../pages/Board'),
};

/**
 * 应用级导航的唯一来源：宽屏常驻左侧栏，窄屏由顶栏汉堡按钮弹成 Drawer
 * （见 ui/layout.tsx 的 Sidebar）。没有底部 tab 栏。
 *
 * 主页永远是对话。Bot 入口放在「资源」下面，打开对话页右侧的辅助栏，
 * 不是另一个独立页面（见 pages/CourseChat.tsx 与 store/botPanel.ts）。
 * 「设置」也不在这里：它是全局弹窗，入口在侧栏底部。
 */
export function useAppNav(catalog?: PluginCatalog): NavConfig {
  const { t } = useTranslation('common');
  const { t: text } = useTranslation('interface');
  const { pathname, search } = useLocation();
  const pages = navigationEntries(catalog);
  const query = new URLSearchParams(search);
  const selected = pages.find(p => pathname === `/plugins/${p.instance.id}` && (query.has('placement') ? query.get('placement') === p.placement.id : !query.has('view') || query.get('view') === p.placement.viewId));
  const navigate = useNavigate();
  /** 主页 / Bot 两个动作项与普通导航同为换页：走工作区转场，把收尾动作带进转场后执行。 */
  const goWorkspace = (from: string, after?: () => void) => {
    Promise.resolve(routeChunks[from]().catch(() => {})).then(() => {
      withRegionViewTransition(workspaceRegion(), 'page-workspace', () => { navigate(from); after?.(); });
    });
  };
  const createSession = useCourseChat((s) => s.createSession);
  const activeId = useCourseChat((s) => s.activeId);
  const botOpen = useBotPanel((s) => s.open);
  const chatPage = ['/', '/chat', '/course-chat'].includes(pathname) || pathname.startsWith('/settings');
  const value = selected ? `plugin:${selected.entry.id}` : chatPage ? (botOpen ? 'bot' : activeId == null ? 'home' : '')
    : /^\/(library|player)(\/|$)/.test(pathname) ? 'resources' : ['/board', '/tasks'].includes(pathname) ? 'tasks' : '';
  const items: NavItem[] = [
    {
      // 主页就是待输入的新会话；后台生成和已有草稿仍沿用会话 store 的保留规则。
      value: 'home',
      label: text('nav.home'),
      icon: <SidebarIcon name="home" />,
      onClick: () => {
        void createSession();
        useBotPanel.getState().setOpen(false);
        goWorkspace('/', focusChatComposer);
      },
      testId: 'nav-rail-chat',
    },
    {
      value: 'resources',
      label: text('nav.resources'),
      icon: <SidebarIcon name="library" />,
      to: '/library',
      load: routeChunks['/library'],
      testId: 'nav-rail-home',
    },
    {
      value: 'bot',
      label: text('nav.bot'),
      hint: text('nav.botHint'),
      icon: <SidebarIcon name="bot" />,
      onClick: () => {
        // Bot 面板是懒加载的：先热 chunk 再开面板，避免入口点下去后面板迟一拍凭空弹出。
        preloadChunk(() => import('../pages/BotWorkspace'));
        useBotPanel.getState().setOpen(true);
        goWorkspace('/');
      },
      testId: 'nav-rail-bot',
    },
  ];
  // 看板只是一个挂载位：有用户组件挂在 board.main 上才出现入口。
  // 当前就在看板页时保留入口，避免高亮项凭空消失。
  if (hasBoardComponents(catalog) || ['/board', '/tasks'].includes(pathname)) items.push({
    value: 'tasks',
    label: t('board.title'),
    icon: <SidebarIcon name="grid" />,
    to: '/board',
    load: routeChunks['/board'],
    testId: 'nav-rail-tasks',
  });
  items.push(...pages.map(p => ({ value: `plugin:${p.entry.id}`, label: p.title, icon: <SidebarIcon name="puzzle" />, to: p.url, load: () => import('../plugins/PluginPage'), testId: `nav-plugin-${p.entry.id}` })));
  return { value, items };
}
