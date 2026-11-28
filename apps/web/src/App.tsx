import { Suspense, lazy, useEffect } from 'react';
import { HashRouter, Navigate, Route, Routes, useLocation, useParams, useSearchParams } from 'react-router-dom';
import AppLayout from './components/AppLayout';
import { useMobileGlobals } from './utils/useMobile';
import { isModelMetaStale, refreshModelMeta } from './api/modelMeta';
import { useSettings } from './store/settings';
import { resumePendingTranscriptions } from './pipelines/transcribeQueue';
import { backfillCovers } from './pipelines/coverQueue';
import { startStudyTracking } from './store/studyTime';
import './app-viewport.css';
import './view-transitions.css';
import SettingsModal from './components/SettingsModal';
import { preloadOnIntent } from './utils/preload';
import { FeedbackHost, PageLoader } from './ui';
import { openSettingsFromHash } from './components/settingsDialogStore';
import CloudActivity from './cloud/Activity';
import { useBotPanel } from './store/botPanel';
import { HTML_FILE_PREVIEW_PATH } from './components/deliveryPreviewFile';

/*
 * 按路由拆包：对话也按需加载，直接打开看板不下载对话界面。
 * 以前七个页面和设置弹窗全部打进同一个 App chunk（约 1.4 MB / gzip 440 KB），
 * 打开首页也要等资源库、播放器、PDF 阅读器的代码一起下完。
 */
// 设置弹窗不在这里拆：各页面的「设置」按钮和它同一个文件，拆了也会被首页带回主包。
// 它最重的部分（十个设置模块）在设置 PR 里已经改成按模块懒加载。
const pages = {
  chat: () => import('./pages/CourseChat'),
  library: () => import('./pages/Library'),
  player: () => import('./pages/Player'),
  study: () => import('./pages/Study'),
  bot: () => import('./pages/BotWorkspace'),
  widget: () => import('./pages/WidgetPreview'),
  deliveryHtml: () => import('./pages/DeliveryHtmlPreview').then(module => ({ default: module.DeliveryHtmlPreview })),
  tasks: () => import('./pages/Board'),
};
const Library = lazy(pages.library);
const CourseChat = lazy(pages.chat);
const Player = lazy(pages.player);
const Study = lazy(pages.study);
const BotWorkspace = lazy(pages.bot);
const WidgetPreview = lazy(pages.widget);
const DeliveryHtmlPreview = lazy(pages.deliveryHtml);
const Board = lazy(pages.tasks);
const PluginPage = lazy(() => import('./plugins/PluginPage'));

/**
 * #/bot 与 #/bot?thread=… 不再是一个页面：Bot 是对话主页右侧的一项功能。
 * 旧链接（网关「接管」、书签）落到这里时打开 Bot 栏并切到那条线程，再回到主页。
 */
function OpenBot() {
  const [search] = useSearchParams();
  const thread = search.get('thread');
  useEffect(() => { useBotPanel.getState().openThread(thread); }, [thread]);
  return <Navigate to="/" replace />;
}

/** Old bookmarks keep their folder, sessions and thread selection. */
function OpenLegacyFolder() {
  const { projectId } = useParams();
  const location = useLocation();
  return <Navigate replace to={location.pathname.endsWith('/files')
    ? `/library?folder=${encodeURIComponent(projectId!)}`
    : `/library/folders/${projectId}/chat${location.search}`} />;
}

export default function App() {
  useMobileGlobals();

  // 学习时长追踪：全局一份，随应用生命周期跑（可见 + 未空闲才计时，见 store/studyTime.ts）。
  // 放在 App 而不是学习页里，是因为「在线时长」本来就不该只在那个页面被统计。
  useEffect(() => startStudyTracking(), []);

  // 指向导航时预取目标，不在看板空闲期间下载所有播放器/阅读器。
  // 资料库预取的是它要落的那一面：绝大多数人打开的是资源目录，本地课程表（IndexedDB 全表 + 拖拽）
  // 那份分包只在本地模式/旧书签/导入覆盖层时才需要，不在这里预取，免得弱网白下几十 KB。
  useEffect(() => preloadOnIntent({
    '/library': () => import('./pages/ResourceLibrary'),
    '/player': pages.player,
    '/study': pages.study,
    '/board': pages.tasks,
    [HTML_FILE_PREVIEW_PATH]: pages.deliveryHtml,
  }), []);

  // 启动时把上次没转完的视频接着转（刷新/关页会中断任务，但已完成段落了库，续跑不重复计费）
  useEffect(() => {
    void resumePendingTranscriptions();
  }, []);

  // 封面回填：给功能上线前导入的、以及上次生成失败的资源补封面。
  // 放在启动而不是导入路径上，是因为它天然是「补齐历史数据」的活；队列串行，
  // 不会和用户此刻正在做的事抢解码器。
  useEffect(() => {
    void backfillCovers();
  }, []);

  // 模型能力元数据（models.dev）：思考参数长什么样**完全由它决定**，所以不能只在
  // 设置页拉 —— 首次使用或缓存结构升级后，元数据缺失会让「思考深度」控件直接不出现。
  // 失败静默：离线时回退到「只知道能不能思考」，其余功能不受影响。
  //
  // 目录只补全能力；自定义接入无需先登记 models.dev 供应商。
  const catalogsKey = useSettings((s) =>
    s.providers
      .map((p) => p.catalogId)
      .filter((c) => c.trim().length > 0)
      .join('\0'),
  );
  useEffect(() => {
    if (!isModelMetaStale()) return;
    void refreshModelMeta(catalogsKey.split('\0')).catch(() => {});
  }, [catalogsKey]);

  // #/settings 与 #/settings/<module> 不是独立页面，而是「在当前页唤起设置弹窗」的入口。
  // HashRouter 不会把 hash 变化当成路由导航，所以用原生事件监听。
  useEffect(() => {
    const onHash = () => openSettingsFromHash();
    window.addEventListener('hashchange', onHash);
    onHash(); // 处理直接打开 #/settings 的冷启动场景
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <HashRouter>
      <div className="app-viewport">
        <CloudActivity />
        <FeedbackHost />
        {/* 设置是全局弹窗而不是路由：挂在 App 根部一次，任何页面都能唤起，
            且唤起时不会把用户当前位置顶掉（见 components/SettingsModal.tsx）。 */}
        <SettingsModal />
        <Suspense fallback={<PageLoader label="正在加载页面…" />}>
          <Routes>
            <Route element={<AppLayout />}>
              {/* 主页永远是对话；/chat、/course-chat 是旧地址，保留以免书签失效。 */}
              <Route path="/" element={<CourseChat />} />
              <Route path="/chat" element={<CourseChat />} />
              <Route path="/course-chat" element={<CourseChat />} />
              <Route path="/bot" element={<OpenBot />} />
              <Route path="/projects" element={<Navigate to="/library" replace />} />
              <Route path="/projects/:projectId" element={<OpenLegacyFolder />} />
              <Route path="/projects/:projectId/files" element={<OpenLegacyFolder />} />
              <Route path="/library/folders/:projectId/chat" element={<BotWorkspace />} />
              <Route path="/library" element={<Library />} />
              <Route path="/player/:id" element={<Player />} />
              <Route path="/study" element={<Study />} />
              <Route path="/tasks" element={<Navigate to="/board" replace />} />
              <Route path="/board" element={<Board />} />
              <Route path="/plugins" element={<PluginPage />} />
              <Route path="/plugins/:instanceId" element={<PluginPage />} />
              {/* #/settings 不是独立页面，而是唤起设置弹窗的入口（见上面的 useEffect）。
                  这里仍渲染默认首页，让用户「改完设置就能接着用」。 */}
              <Route path="/settings/*" element={<CourseChat />} />
            </Route>
            {/* show_widget HTML 的独立预览页；源码通过 BroadcastChannel 传递，不进 URL。 */}
            <Route path="/widget-preview" element={<WidgetPreview />} />
            <Route path={HTML_FILE_PREVIEW_PATH} element={<DeliveryHtmlPreview />} />
          </Routes>
        </Suspense>
      </div>
    </HashRouter>
  );
}
