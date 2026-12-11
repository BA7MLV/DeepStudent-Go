import { Suspense, lazy, memo, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { recordChatRender } from '../client/chat-diagnostics';
import type { ComponentProps } from '@ant-design/x-markdown';
import { Markdown as XMarkdown } from '../components/markdown/Markdown';
import { MaterialImage } from '../components/MaterialImage';
import { WebsiteLink } from '../components/markdown/WebsiteLink';
import { WebsiteCitations } from '../components/markdown/WebsiteCitations';
import { useNavigate } from 'react-router-dom';
import Send from 'kubai-icons-react/line/icons/send';
import SquarePen from 'kubai-icons-react/line/icons/square-pen';
import Stop from 'kubai-icons-react/line/icons/stop';
import {
  Button,
  Dropdown,
  Input,
  Tooltip,
} from '@heroui/react';
import { MarkdownCode, MarkdownPre } from '../components/mermaid/markdown';
import { MarkdownTable } from '../components/MdTable';
import WidgetStreamFrame from '../components/WidgetStreamFrame';
import ChatAddMenu from '../components/ChatAddMenu';
import type { ComposerPaste, InlineSkillInputHandle } from '../components/InlineSkillInput';
// CodeMirror 全家桶(~130KB gzip)只服务这个输入框,懒加载别让对话首屏静态依赖它。
const InlineSkillInput = lazy(() => import('../components/InlineSkillInput'));
import SkillMessageContent from '../components/SkillMessageContent';
import ChatProjectPicker from '../components/ChatProjectPicker';
import ChatShellApproval from '../components/ChatShellApproval';
import { projectDisplayName } from '../projects/chatProjects';
import { DismissOnPageScroll, useOverlayRoom } from '../ui/overlaySurface';
import ComposerExpand from '../components/ComposerExpand';
import { ChatComposer, ChatComposerTools } from '../components/ChatComposer';
import { ChatAttachmentDraft, ChatMessageAttachments, ChatPublishedFiles } from '../components/ChatAttachments';
import { useChatAttachments } from '../store/chatAttachments';
import { usePageOriginals } from '../client/usePageOriginals';
import { useEditorDraft } from '../client/useEditorDraft';
import { EditorDraftActions } from '../components/EditorDraftActions';
import { validEditorDraftContent } from '@wangke/contracts/editor-drafts';
import { MAX_CHAT_ATTACHMENTS } from '../chat/attachments';
import { pastedTextAttachment } from '../chat/paste';
import VoiceInput from '../components/VoiceInput';
import { StreamParagraph, PendingReply, useMessageEnter } from '../components/motion';
import ResponseTimeline from '../components/ResponseTimeline';
import VirtualMessages, { type VirtualMessagesHandle } from '../components/VirtualMessages';
import ChatMessageNav from '../components/ChatMessageNav';
import { useMessageDeletion } from '../components/useMessageDeletion';
import { useChatScroll } from '../components/useChatScroll';
import ChatHistorySkeleton from '../components/ChatHistorySkeleton';
import ChatSyncStatus from '../components/ChatSyncStatus';
import { db } from '../store/db';
import { displayChatError, displayChatFailure, isModelConfigError } from '../utils/chatError';
import { openSettings } from '../components/settingsDialogStore';
import AskCard from '../components/AskCard';
import FolderPlanCard from '../components/FolderPlanCard';
import { ArtifactEditProvider } from '../components/ArtifactEditor';
import AssistantContent from '../components/AssistantContent';
import { readChatHistory } from '../store/chatHistory';
import WidgetMessage from '../components/WidgetMessage';
import ContextUsageButton from '../components/ContextUsageButton';
import { useContextCompression } from '../components/useContextCompression';
import { EMPTY_COMPRESSION, retainedContext, useContextCompressionStore } from '../store/contextCompression';
import { useCourseChat, reflectArtifactEdit, type CourseChatMessage, type QueuedMessage } from '../store/courseChat';
import { useChatNotifications } from '../store/chatNotifications';
import { useSettingsDialog } from '../components/settingsDialogStore';
import { decisionConfigOf, useSettings } from '../store/settings';
import { estimateTokens } from '../harness/context';
import { loadSessionSkillMeta, skillMetaBlock } from '../skills/store';
import { buildSessionMarkdown, exportFileName, markdownToPlainText } from '../utils/chatExport';
import { copyWithFeedback } from '../utils/copyFeedback';
import { CopyButton } from '../ui/copy-button';
import { extractChatSources, type ChatSource } from '../utils/chatSources';
import { useMediaQuery } from '../utils/useMobile';
import { messageTime } from '../utils/messageTime';
import { chatGreeting } from '../utils/chatGreeting';
import { PageShell, Sym, toast, useResolvedDark, useSkeletonGate } from '../ui';
import { useBotPanel } from '../store/botPanel';
import { PluginSlot } from '../plugins/PluginSlot';
import { PluginActions } from '../plugins/PluginActions';
import './course-chat.css';

/** Bot 栏按需加载：不开 Bot 的人不下载它。 */
const BotPanel = lazy(() => import('./BotWorkspace').then((module) => ({ default: module.BotPanel })));

/** Completed segments keep their parsed Markdown and interactive descendants while the tail grows. */
const AnswerMarkdown = memo(function AnswerMarkdown({ content, streaming, link }: {
  content: string; streaming: boolean; link: React.ComponentType<ComponentProps>;
}) {
  const components = useMemo(() => ({ ...ANSWER_COMPONENTS, a: link }), [link]);
  return <XMarkdown content={content} components={components}
    streaming={{ hasNextChunk: streaming, tail: streaming ? { component: StreamTailCircle } : false }} />;
});
const ANSWER_COMPONENTS = { p: StreamParagraph, code: MarkdownCode, pre: MarkdownPre, table: MarkdownTable };

/** A virtual slot subscribes to its message, never to the streaming array.
 * Default memo also compares its root-render function, including action closures. */
const MessageSubscription = memo(function MessageSubscription({ messageKey, index, children }: {
  messageKey: string; index: number;
  children: (message: CourseChatMessage, index: number) => React.ReactNode;
}) {
  if (import.meta.env.DEV) recordChatRender('MessageSubscription', messageKey);
  const message = useCourseChat(state => state.messages.find(item => item.key === messageKey));
  return message ? children(message, index) : null;
});

// Replay only after a full reload, not when returning from another route.
let welcomeEntrancePlayed = false;

/**
 * 一条消息下面的操作行。
 *
 * 只放**能真跑**的动作 —— 摆一个点了没反应的菜单项比不摆更伤信任
 * （同一取舍见 `AppBarSearch` 的注释）。
 *
 * 三组动作按「这条消息是什么」分：
 * - **复制**：两者都有；
 * - **重试**：两者都有，但语义不同 —— 回答上是「接着写 / 重新生成」，提问上是
 *   「重新回答这句话」（删掉这一问一答再重发，见 store 的 `retryMessage`）。
 *   入口给两处是有意的：想换一次回答时，视线可能停在回答末尾，也可能停在自己刚打完的那句上；
 * - **分支**：两者都有。从提问处分叉（换个问法再问）与从回答处分叉（沿这个方向往下走）
 *   都是真实需求。
 *
 * 默认透明、鼠标移上来或键盘焦点进入才显形：长回答里每条下面都挂着四颗图标，
 * 会把正文流切碎。触屏助手操作常显，用户消息则长按气泡打开菜单。
 *
 * **助手与用户的操作行排布不同**：助手没有气泡，操作行跟着正文左对齐、排在正文之下；
 * 用户有气泡，操作行**挂在气泡外面**（另起一行、与气泡右缘对齐）—— 塞进气泡里的话，
 * 悬停时那块底色会跟着长出一条图标行，把气泡本身的内容挤变形（见 course-chat.css）。
 *
 * 见 docs/plans/2026-10-15-流式续传与分支-design.md §4。
 */
function MessageActions({
  content,
  isUser,
  busy,
  canRetry,
  retryHint,
  onRetry,
  onFork,
  onExport,
  onDelete,
}: {
  content: string;
  /** 用户消息：复制 / 重试 / 分支三颗（重试是「重新回答这句话」，见 store 的 `retryMessage`）。
   *  只有「更多」菜单（复制纯文本 / 导出会话）是助手专有。 */
  isUser: boolean;
  /** 生成中：分支与重试都不可用（库里还没有那条正在流的消息，切过去会缺一截） */
  busy: boolean;
  /** 这条消息能不能重试：提问要「它的回答就是最后一条」，回答要「中断过」或「是最后一条完整回答」 */
  canRetry: boolean;
  /** 重试键的 tooltip。两种语义（继续写 / 重新生成）必须说得不一样，否则用户不知道会得到什么 */
  retryHint: string;
  onRetry: () => void;
  onFork: () => void;
  onExport: () => void;
  onDelete: () => void;
}) {
  const { t: chatText } = useTranslation('common');
  /** 消息在长会话里滚动：菜单要让开顶栏与输入条，并随页面滚动收起 */
  const room = useOverlayRoom();
  /** 操作行里的一颗图标。外观 / 禁用 / tooltip 三样收在一处，免得四颗按钮各写一遍 */
  const action = (
    label: string,
    icon: React.ReactNode,
    onPress: () => void,
    testId: string,
    disabled = false,
  ) => (
    <Tooltip>
      <Tooltip.Trigger>
        <Button
          isIconOnly
          variant="tertiary"
          size="sm"
          className="course-chat__action"
          aria-label={label}
          isDisabled={disabled}
          data-testid={testId}
          onPress={onPress}
        >
          {icon}
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Content {...room}>
        <p>{label}</p>
      </Tooltip.Content>
    </Tooltip>
  );

  const copyLabel = isUser ? chatText('chatPanel.copyQuestion') : chatText('chatPanel.copyAnswer');

  return (
    <div className="course-chat__actions" data-testid="chat-message-actions">
      <CopyButton text={content} label={copyLabel} isIconOnly variant="tertiary" size="sm"
        className="course-chat__action" data-testid="chat-copy-message" />

      {/* 重试：中断过的回答是「接着写」，完整的最后一条是「重新生成」，
          提问上则是「重新回答这句话」——
          三种语义由调用方给出不同的说法（见 retryHint），一颗图标两种消息共用 */}
      {action(retryHint, <Sym name="refresh" />, onRetry, 'chat-retry-message', busy || !canRetry)}

      {action(chatText('chatPanel.fork'), <Sym name="fork" />, onFork, 'chat-fork-message', busy)}
      {action(chatText('chatPanel.deleteMessage'), <Sym name="delete" />, onDelete, 'chat-delete-message', busy)}

      {!isUser && (
        <DismissOnPageScroll>
        <Dropdown>
          {/* ⚠️ 与 ModelPicker 同一个坑：Dropdown.Trigger 自己渲染 <button>，
              里面不能再套 HeroUI 的 Button（会产出 `<button><button>`）。外观直接挂类名。 */}
          <Dropdown.Trigger
            className="course-chat__action"
            aria-label={chatText('chatPanel.more')}
            data-testid="chat-message-more"
          >
            <Sym name="more_horiz" />
          </Dropdown.Trigger>
          <Dropdown.Popover placement="bottom start" {...room}>
            <Dropdown.Menu
              onAction={(key) => {
                if (key === 'copy-plain') void copyWithFeedback(markdownToPlainText(content), chatText('chatPanel.copiedPlain'));
                else if (key === 'export') onExport();
              }}
            >
              <Dropdown.Item id="copy-plain" textValue={chatText('chatPanel.copyPlain')} data-testid="chat-copy-plain">
                <span className="course-chat__menu-item">
                  复制纯文本
                </span>
              </Dropdown.Item>
              <Dropdown.Item id="export" textValue={chatText('chatPanel.exportSession')} data-testid="chat-export-session">
                <span className="course-chat__menu-item">
                  导出本次会话
                </span>
              </Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
        </DismissOnPageScroll>
      )}
    </div>
  );
}

/** 长消息默认展示六行；触屏长按仍可查看时间、复制完整提问与操作。 */
function UserMessageBubble({ message, busy, canRetry, onRetry, onFork, onDelete }: {
  message: CourseChatMessage;
  busy: boolean;
  canRetry: boolean;
  onRetry: () => void;
  onFork: () => void;
  onDelete: () => void;
}) {
  const { t: chatText } = useTranslation('common');
  const touchMenu = useMediaQuery('(hover: none), (pointer: coarse), (max-width: 640px)');
  /** 长按菜单跟随消息：让开顶栏与输入条，页面一滚就收起 */
  const room = useOverlayRoom();
  const isNarrow = useMediaQuery('(max-width: 900px)');
  const textRef = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const measure = () => setOverflows(text.scrollHeight > parseFloat(getComputedStyle(text).lineHeight) * 6 + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [message.content, touchMenu]);
  const content = <span ref={textRef} id={`user-text-${message.key}`} className="course-chat__user-text"
    data-collapsed={overflows && !expanded}><SkillMessageContent content={message.content || chatText('chatPanel.imageMessage')} ids={message.explicitSkillIds} /></span>;
  return (
    <div className="course-chat__user-content" data-dust-surface>
    <ChatMessageAttachments files={message.attachments} />
    <div className="course-chat__bubble course-chat__bubble--user">
    {!touchMenu ? content : (
    <DismissOnPageScroll>
    <Dropdown trigger="longPress">
      <Dropdown.Trigger className="course-chat__user-trigger"
        aria-label={chatText('chatPanel.userMessageAria')} data-testid="chat-user-message-trigger">
        {content}
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end" className="course-chat__message-menu" {...room}>
        {message.createdAt != null && (
          <time className="course-chat__message-time" dateTime={new Date(message.createdAt).toISOString()} data-testid="chat-message-time">
            {messageTime(message.createdAt)}
          </time>
        )}
        <Dropdown.Menu aria-label={chatText('chatPanel.askActions')} disabledKeys={busy || message.rowId == null ? ['retry', 'fork', 'delete'] : canRetry ? [] : ['retry']}
          onAction={(key) => {
            if (key === 'retry') onRetry();
            else if (key === 'fork') onFork();
            else if (key === 'delete') onDelete();
            else if (key === 'copy') void copyWithFeedback(message.content, chatText('chatPanel.copiedQuestion'));
          }}>
          <Dropdown.Item id="copy" textValue={chatText('courseChat.copy')} data-testid="chat-user-copy"><Sym name="content_copy" />{chatText('courseChat.copy')}</Dropdown.Item>
          <Dropdown.Item id="retry" textValue={chatText('chatPanel.retry')} data-testid="chat-user-retry"><Sym name="refresh" />{chatText('chatPanel.retry')}</Dropdown.Item>
          <Dropdown.Item id="fork" textValue={chatText('courseChat.forkMenu')} data-testid="chat-user-fork"><Sym name="fork" />{chatText('courseChat.forkMenu')}</Dropdown.Item>
          <Dropdown.Item id="delete" textValue={chatText('chatPanel.deleteMessage')} data-testid="chat-user-delete"><Sym name="delete" />{chatText('chatPanel.deleteMessage')}</Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
    </DismissOnPageScroll>
    )}
    {overflows && <Button size="sm" variant="tertiary" className="course-chat__user-expand"
      aria-expanded={expanded} aria-controls={`user-text-${message.key}`}
      data-testid="chat-user-expand" onPress={() => setExpanded((value) => !value)}>
      {expanded ? chatText('chatPanel.collapse') : chatText('chatPanel.expand')}<Sym name="keyboard_arrow_down" />
    </Button>}
    </div>
    </div>
  );
}

/**
 * 来源直接显示文件名，点击文件名打开原文，不增加计数或折叠层级。
 *
 * 数据是从回答正文里**解析**出来的（见 utils/chatSources.ts 的说明），不是新字段 ——
 * 系统提示词本来就要求模型保留课程链接与时间戳。所以这里没有「模型没按格式写就为空」
 * 之外的失败模式：解析不到就不渲染这一行。
 */
function SourceList({ sources }: { sources: ChatSource[] }) {
  const { t: chatText } = useTranslation('common');
  const navigate = useNavigate();
  if (sources.length === 0) return null;

  return (
    <div className="course-chat__sources" data-testid="chat-sources" aria-label={chatText('courseChat.sources')}>
          {sources.map((source) => (
            <div key={source.courseId} className="course-chat__source" data-testid="chat-source-item">
              <a
                className="course-chat__source-link"
                title={chatText('courseChat.openSource', { name: source.courseName })}
                href={`#/player/${encodeURIComponent(source.courseId)}`}
                onClick={(event) => {
                  // 与正文里的课程链接同一套跳转：HashRouter 拥有 hash，别让浏览器重新加载
                  event.preventDefault();
                  navigate(`/player/${source.courseId}`);
                }}
              >
                <span className="course-chat__source-name">{source.courseName}</span>
              </a>
            </div>
          ))}
    </div>
  );
}

/**
 * AI 助手页（默认首页）。
 *
 * **有课与没课是两种模式，不是两种权限**：没导入任何课程时它照样能回答问题，
 * 只是答案来自通用知识而不是他的课程数据（模式切换见 harness/libraryAssistant.ts
 * 的 `libraryAssistantTools` 与 `libraryAssistantSystemPrompt`）。所以这个页面
 * 从不因为「库里是空的」而禁用输入框 —— 那样等于告诉用户「不导入就用不了」。
 *
 * 这个组件**刻意只剩视图职责**：会话，消息，流式中间态，悬着的提问/确认全在
 * `store/courseChat.ts`。原因是「切到别的页面再回来也要接着跑」——状态跟着路由走的话，
 * 离开页面就等于把正在生成的对话扔了（详见该 store 顶部的说明）。
 *
 * UI 为 HeroUI v3（Tailwind v4 + React Aria）：会话切换走 Select，输入走 TextArea，
 * 深度档位走 ToggleButtonGroup，提示走全局 toast / confirmDialog。
 */
/** 数课程期间只显示欢迎标题的骨架。 */
function CourseCountSkeleton() {
  const { t: chatText } = useTranslation('common');
  return (
    <div className="course-chat__empty-skel t-skel" role="status" aria-label={chatText('courseChat.preparing')}>
      <div className="t-skel-skeleton is-pulsing" aria-hidden="true">
        <div className="course-chat__empty-skel__head" />
      </div>
      <span className="sr-only">正在准备聊天…</span>
    </div>
  );
}

/**
 * 流式尾巴：一颗**黑色圆点**，替掉 XMarkdown 默认的 `▋`。
 *
 * 落在哪：XMarkdown 会把 `<xmd-tail>` 插进 markdown AST 的**最后一个文本 token**
 * 之后（见它 Parser 的 `configureTailInjection`）—— 也就是下一个字符将出现的位置。
 * 圆点跟着文字一起长，眼睛不用去屏幕底部找「生成到哪了」。
 *
 * 为什么是圆点：默认的方块 `▋` 与文字笔画一样重，长文本里会读成一个错字；
 * 竖线是终端传统，这个产品里没有对应物。圆点轻一档，闪一闪只表示
 * 「这儿还在写」，不假装自己是内容。
 *
 * 颜色取 `--foreground`（浅色主题下就是黑）：深色主题里死黑会看不见，
 * 而「跟文字同色的指示符」在任何主题里都成立 —— 用户要的「黑色圆形」
 * 在默认浅色主题下正是这个 token 的值。
 */
function StreamTailCircle() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const dot = ref.current;
    if (!dot) return;
    let visible = true;
    const sync = () => { dot.style.animationPlayState = visible && !document.hidden ? 'running' : 'paused'; };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
    observer.observe(dot);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', sync); };
  }, []);
  return <span ref={ref} className="course-chat__stream-dot" data-testid="chat-stream-dot" aria-hidden="true" />;
}

/**
 * 排队条：生成中投递、**还没交出去**的话。
 *
 * 三条设计（与 store 的三条不变量一一对应，见 courseChat.ts 文件头）：
 *
 * 1. **逐条可编辑**：排队的那几秒里用户常常后悔，能改就不必删了重打。
 *    改成空白 = 删掉（与 store 的 `updateQueued` 同款语义，留一条永远发不出去的
 *    空气泡没有意义）；
 * 2. **逐条可插队**（闪电键）：`sendQueuedNow`。想提前说一条就说一条，
 *    所以不需要拖拽排序 —— 桌面端 Codex 那套可拖拽队列在这里是过度设计；
 * 3. **整条可清空**（右上角）：停止生成之后想彻底收手时用。
 *
 * 位置在输入卡**正上方**：它和输入框是同一件事的两种状态（「已经排上的」
 * 与「正在打的」），分居两地会让用户以为队列是另一个功能区。
 */
function QueueBar({
  items,
  onEdit,
  onRemove,
  onSendNow,
  onClear,
}: {
  items: QueuedMessage[];
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
  onSendNow: (id: string) => void;
  onClear: () => void;
}) {
  const { t: chatText } = useTranslation('common');
  /** 排队条的提示：让开顶栏与输入条。放在提前 return 之前，保证 hook 顺序稳定。 */
  const room = useOverlayRoom();
  if (items.length === 0) return null;
  return (
    <div className="course-chat__queue" data-testid="chat-queue">
      <div className="course-chat__queue-head">
        <span className="course-chat__queue-label">
          <Sym name="schedule" aria-hidden="true" />
          排队中 · {items.length}
        </span>
        <Tooltip>
          <Tooltip.Trigger>
            <Button
              isIconOnly
              variant="tertiary"
              size="sm"
              className="course-chat__queue-clear"
              aria-label={chatText('courseChat.clearQueue')}
              data-testid="chat-queue-clear"
              onPress={onClear}
            >
              <Sym name="delete" />
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content {...room}>
            <p>清空排队</p>
          </Tooltip.Content>
        </Tooltip>
      </div>
      <div className="course-chat__queue-list">
        {items.map((item, index) => (
          <div className="course-chat__queue-item" key={item.id} data-testid="chat-queue-item">
            <span className="course-chat__queue-index" aria-hidden="true">
              {index + 1}
            </span>
            <Input
              className="course-chat__queue-input"
              aria-label={chatText('courseChat.queueItem', { index: index + 1 })}
              data-testid="chat-queue-input"
              value={item.text}
              onChange={(event) => onEdit(item.id, event.target.value)}
            />
            <Tooltip>
              <Tooltip.Trigger>
                <Button
                  isIconOnly
                  variant="tertiary"
                  size="sm"
                  className="course-chat__queue-btn"
                  aria-label={chatText('courseChat.insertNow')}
                  data-testid="chat-queue-send-now"
                  onPress={() => onSendNow(item.id)}
                >
                  <Sym name="bolt" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content {...room}>
                <p>立刻插入这条，不等这一轮答完</p>
              </Tooltip.Content>
            </Tooltip>
            <Tooltip>
              <Tooltip.Trigger>
                <Button
                  isIconOnly
                  variant="tertiary"
                  size="sm"
                  className="course-chat__queue-btn"
                  aria-label={chatText('courseChat.deleteQueued')}
                  data-testid="chat-queue-remove"
                  onPress={() => onRemove(item.id)}
                >
                  <Sym name="close" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content {...room}>
                <p>删掉这条</p>
              </Tooltip.Content>
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Context estimation is a small independent subscriber, not an input/page
 * subscription to every streaming character. */
function CourseChatContextUsage() {
  if (import.meta.env.DEV) recordChatRender('CourseChatContextUsage');
  const activeId = useCourseChat(s => s.activeId), messages = useCourseChat(s => s.messages);
  const draft = useCourseChat(s => s.draft), loading = useCourseChat(s => s.loading), loaded = useCourseChat(s => s.loaded);
  const skillIds = useCourseChat(s => s.skillIds), contextCourses = useCourseChat(s => s.contextCourses);
  const pendingAsk = useCourseChat(s => s.pendingAsk), pendingPlan = useCourseChat(s => s.pendingPlan);
  const ctxWin = useSettings(s => s.contextWindow);
  const compressionEnabled = useSettings(s => s.jev.contextCompression && !!decisionConfigOf(s).apiKey.trim());
  const contextPlan = useContextCompressionStore(s => activeId == null ? EMPTY_COMPRESSION : s.sessions[activeId] ?? EMPTY_COMPRESSION);
  const [skillBlock, setSkillBlock] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    void loadSessionSkillMeta(skillIds).then(metas => { if (!cancelled) setSkillBlock(metas.length ? skillMetaBlock(metas) : undefined); });
    return () => { cancelled = true; };
  }, [skillIds]);
  const breakdown = useMemo(() => ({
    system: estimateTokens(`${skillBlock ?? ''}\n${contextCourses.map(course => course.name).join('\n')}`),
    history: (compressionEnabled ? retainedContext(messages, contextPlan) : messages).reduce((sum, message) => sum + estimateTokens(message.content), 0),
    current: estimateTokens(draft),
  }), [skillBlock, contextCourses, compressionEnabled, messages, contextPlan, draft]);
  const tokens = breakdown.system + breakdown.history + breakdown.current;
  const compression = useContextCompression({ sessionId: activeId, tokens, windowTokens: ctxWin, query: draft,
    busy: loading || !loaded || pendingAsk != null || pendingPlan != null });
  return <ContextUsageButton tokens={tokens} windowTokens={ctxWin} breakdown={breakdown} testId="chat-context-usage"
    compression={compression.state} onCompress={compression.compress}
    isDisabled={loading || !loaded || activeId == null || pendingAsk != null || pendingPlan != null} />;
}

/** Input owns only draft, attachments and task/interaction controls. Ordinary
 * assistant text never changes these selectors. */
const CourseChatInputRegion = memo(function CourseChatInputRegion({ composerRef, composerHoldRef, pinIfSticking, onSelectProject }: {
  composerRef: React.RefObject<InlineSkillInputHandle | null>; composerHoldRef: React.RefObject<HTMLDivElement | null>;
  pinIfSticking: () => void; onSelectProject: () => void;
}) {
  if (import.meta.env.DEV) recordChatRender('CourseChatInputRegion');
  const { t } = useTranslation('interface');
  const { t: chatText } = useTranslation('common');
  /** 发送键的提示：让开顶栏与输入条 */
  const room = useOverlayRoom();
  const touch = useMediaQuery('(pointer: coarse)');
  const activeId = useCourseChat(s => s.activeId), loaded = useCourseChat(s => s.loaded), loading = useCourseChat(s => s.loading);
  const draft = useCourseChat(s => s.draft), setDraft = useCourseChat(s => s.setDraft), send = useCourseChat(s => s.send), stop = useCourseChat(s => s.stop);
  const turnSkillIds = useCourseChat(s => s.turnSkillIds), setTurnSkillIds = useCourseChat(s => s.setTurnSkillIds);
  const availableSkillIds = useCourseChat(s => s.skillIds);
  const pendingAsk = useCourseChat(s => s.pendingAsk), pendingPlan = useCourseChat(s => s.pendingPlan), project = useCourseChat(s => s.project);
  const composerAsk = useCourseChat(s => s.pendingAsk ? s.messages.find(message => message.key === s.pendingAsk!.messageKey)?.ask : undefined);
  const attachmentItems = useChatAttachments(s => s.items);
  const serverDraft = useEditorDraft('course-chat', activeId && loaded ? String(activeId) : undefined);
  const savedContent = serverDraft.entry?.confirmed?.content;
  const savedText = savedContent && 'text' in savedContent ? savedContent.text : undefined;
  const plainDraft = !pendingAsk && !pendingPlan && !project && !turnSkillIds.length && !attachmentItems.length;
  const input = { text: draft };
  const draftsMatch = plainDraft && savedText === draft;
  usePageOriginals(() => {
    const state = useCourseChat.getState();
    const { sessionKey, items, parked } = useChatAttachments.getState();
    return Object.entries({ ...parked, [sessionKey]: items }).flatMap(([key, files]) => {
      const text = key === sessionKey ? state.draft : '';
      if ((!text.trim() && !files.length) || (draftsMatch && key === String(activeId) && text === savedText && !files.length)) return [];
      const canSave = key === String(activeId) && state.activeId === activeId && !state.pendingAsk && !state.pendingPlan && !state.project
        && !state.turnSkillIds.length && !files.length && serverDraft.canSaveOnExit && validEditorDraftContent('course-chat', { text });
      return [{ kind: 'assistant', key, input: { text, files: files.map(({ id, file, value }) => ({ id, file, value })) },
        save: canSave ? () => serverDraft.write({ text }, 'exit-save') : undefined }];
    });
  });
  const hasDraft = !!draft.trim() || attachmentItems.length > 0;
  const attachmentsPending = attachmentItems.some(item => !item.value || !!item.error || item.editing);
  const generating = loading && pendingAsk == null && pendingPlan == null;
  const [composerOverflow, setComposerOverflow] = useState(false);
  const voiceDraftBase = useRef('');
  const [voiceEditVersion, setVoiceEditVersion] = useState(0);
  const handlePaste = (event: ComposerPaste) => {
    if (pendingAsk) return;
    const attachments = useChatAttachments.getState(), files = Array.from(event.clipboardData.files);
    if (files.length) { event.preventDefault(); attachments.add(files); return; }
    const file = pastedTextAttachment(event.clipboardData.getData('text/plain'));
    if (!file) return;
    event.preventDefault();
    if (attachments.items.length >= MAX_CHAT_ATTACHMENTS) { toast.error(chatText('courseChat.tooManyAttachments', { count: MAX_CHAT_ATTACHMENTS })); return; }
    attachments.add([file]);
  };
  const submit = () => { setVoiceEditVersion(version => version + 1); void send(useCourseChat.getState().draft, 'queue'); };
  const changeDraft = (value: string) => { setVoiceEditVersion(version => version + 1); setDraft(value); };
  return <ChatComposer className="course-chat__composer" ref={composerHoldRef} data-asking={composerAsk ? 'true' : undefined}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files') && !pendingAsk) event.preventDefault(); }}
    onDrop={event => { if (event.dataTransfer.files.length && !pendingAsk) { event.preventDefault(); useChatAttachments.getState().add(Array.from(event.dataTransfer.files)); } }}>
    {composerAsk && pendingAsk ? <AskCard key={`${activeId}:${pendingAsk.messageKey}`} ask={composerAsk} messageKey={pendingAsk.messageKey}
      active restored={pendingAsk.restored} onPick={async answer => {
        const current = useCourseChat.getState();
        if (current.activeId !== activeId || current.pendingAsk?.messageKey !== pendingAsk.messageKey) throw new Error(chatText('courseChat.askEnded'));
        await current.answerAsk(answer);
      }} /> : <>
      <div className="course-chat__composer-context">
        <ChatAttachmentDraft />
        {plainDraft && <EditorDraftActions inChat draft={serverDraft} original={validEditorDraftContent('course-chat', input) ? input : undefined}
          saved={draftsMatch} restore={savedText && !draft ? () => {
            const state = useCourseChat.getState();
            if (state.activeId === activeId && !state.draft && !state.pendingAsk && !state.pendingPlan && !state.project && !state.turnSkillIds.length && !useChatAttachments.getState().items.length) {
              changeDraft(savedText);
              composerRef.current?.focus();
            }
          } : undefined} />}
      </div>
      <ChatAddMenu disabled={!loaded || !!pendingAsk} onSelectProject={onSelectProject} onSkillInsert={() => composerRef.current?.focus()} />
      <ComposerExpand visible={composerOverflow} key={`expand-${activeId ?? 'draft'}`} value={draft} onChange={changeDraft}
        renderInput={className => <Suspense fallback={null}><InlineSkillInput expanded autoFocus className={className} label={chatText('chatPanel.fullMessage')}
          value={draft} onChange={changeDraft} skillIds={turnSkillIds} availableSkillIds={availableSkillIds} onSkillsChange={setTurnSkillIds} onPaste={handlePaste} /></Suspense>} />
      <div className="course-chat__composer-body">
        <Suspense fallback={null}><InlineSkillInput ref={composerRef} documentKey={activeId} label={t('composer.message')} description={t(touch ? 'composer.touchHelp' : 'composer.desktopHelp')}
          value={draft} onChange={changeDraft} skillIds={turnSkillIds} availableSkillIds={availableSkillIds} onSkillsChange={setTurnSkillIds}
          onPaste={handlePaste} onFocus={pinIfSticking} disabled={!loaded} placeholder={t(touch ? 'composer.touchPlaceholder' : 'composer.placeholder')}
          onOverflowChange={setComposerOverflow} onSubmit={submit} /></Suspense>
      </div>
      <ChatComposerTools className="course-chat__composer-tools" aria-label={t('composer.tools')} orientation="horizontal">
        <PluginActions surface="chat.composer.actions" projectFolderId={project?.folderId} conversation={activeId == null ? undefined : { kind: 'local-chat', id: String(activeId) }} />
        <span className="course-chat__context-usage-slot"><CourseChatContextUsage /></span>
        {generating ? <Tooltip><Tooltip.Trigger><Button isIconOnly variant="tertiary" size="sm"
          aria-label={hasDraft ? chatText('courseChat.queueSend') : chatText('courseChat.stopKeep')}
          className={hasDraft ? 'course-chat__send' : 'course-chat__stop'} data-testid={hasDraft ? 'chat-send' : 'chat-stop'}
          data-kubai-trigger
          isDisabled={hasDraft && (!loaded || attachmentsPending)} onPress={hasDraft ? submit : stop}>
          {hasDraft ? <Send size="1em" trigger="parent" /> : <Stop size="1em" trigger="parent" />}
        </Button></Tooltip.Trigger><Tooltip.Content {...room}><p>{hasDraft ? chatText('courseChat.queueSend') : chatText('courseChat.stopKeep')}</p></Tooltip.Content></Tooltip>
        : <VoiceInput key={activeId ?? 'draft'} holdTargetRef={composerHoldRef} disabled={!loaded || attachmentsPending}
          hasText={hasDraft} editVersion={voiceEditVersion} onStart={() => { voiceDraftBase.current = useCourseChat.getState().draft; }}
          onText={text => { const base = voiceDraftBase.current; setDraft(base ? `${base} ${text}` : text); }} onSend={submit} sendLabel={loading ? chatText('courseChat.queueSend') : chatText('courseChat.send')} />}
      </ChatComposerTools>
    </>}
  </ChatComposer>;
});

export default function CourseChat() {
  if (import.meta.env.DEV) recordChatRender('CourseChat');
  const { t: chatText } = useTranslation('common');
  const isNarrow = useMediaQuery('(max-width: 900px)');
  const [welcomeGreeting] = useState(() => chatGreeting());
  const [importDismissed, setImportDismissed] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const navigate = useNavigate();
  const listRef = useRef<HTMLDivElement | null>(null);
  /**
   * 输入框元素。两件事要用它：
   * ① 随内容自动长高（手机上键盘一弹，可视高度只剩一半，单行的输入框
   *    打三行字就见不着自己写了什么）；
   * ② 聚焦时把消息流吸底（键盘弹出会顶矮面板）。
   */
  const composerRef = useRef<InlineSkillInputHandle>(null);
  const welcomeRef = useRef<HTMLDivElement>(null);
  const composerHoldRef = useRef<HTMLDivElement>(null);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  /** 显隐只写 data-show，避免每次滚动都重渲整棵消息树。 */
  const jumpBtnRef = useRef<HTMLButtonElement | null>(null);
  const ready = useCourseChat((s) => s.ready);
  const sessions = useCourseChat((s) => s.sessions);
  const activeId = useCourseChat((s) => s.activeId);
  useEffect(() => { setImportDismissed(false); setProjectPickerOpen(false); }, [activeId]);
  const loaded = useCourseChat((s) => s.loaded);
  useLayoutEffect(() => {
    useChatAttachments.getState().bind(activeId);
  }, [activeId]);
  const { open: settingsOpen } = useSettingsDialog();
  useLayoutEffect(() => {
    const sync = () => useChatNotifications.getState().setViewing(
      loaded && !settingsOpen && document.visibilityState === 'visible' ? activeId : null,
    );
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      useChatNotifications.getState().setViewing(null);
    };
  }, [activeId, loaded, settingsOpen]);
  const loading = useCourseChat((s) => s.loading);
  const messageLayout = useCourseChat(useShallow(s => s.messages.flatMap(message => [
    message.key, message.role, message.role === 'user' ? message.content : '',
  ])));
  // Content growth belongs to row subscriptions. Refresh this layout projection
  // on membership or task/interaction transitions, not every checkpoint.
  const interactionKey = useCourseChat(s => `${s.pendingAsk?.messageKey ?? ''}|${s.pendingPlan?.messageKey ?? ''}`);
  const messages = useMemo(() => useCourseChat.getState().messages, [messageLayout, activeId, loading, interactionKey]);
  // Only the latest unresolved answer needs an inline status. Older rows keep
  // their retry action, but repeated notices make a long conversation noisy.
  const latestInterruptedKey = useCourseChat(s => [...s.messages].reverse().find(
    message => message.role === 'ai' && message.interrupted && !message.streaming)?.key);
  /** 新追加的消息（发出去的提问 + 助手占位）播一次上浮淡入，见 useMessageEnter */
  const entering = useMessageEnter(messages.map((m) => m.key), activeId);
  const hasOlder = useCourseChat((s) => s.hasOlder);
  const loadingOlder = useCourseChat((s) => s.loadingOlder);
  const historyError = useCourseChat((s) => s.historyError);
  const loadOlder = useCourseChat((s) => s.loadOlder);
  /**
   * 正在生成的会话 id（可能不止一条）。侧栏 Recent 行尾的 分支/归档/删除 据此
   * **只禁那条在跑的**：别的会话在后台跑不影响你操作一条空闲会话。
   */
  const courseCount = useCourseChat((s) => s.courseCount);
  const project = useCourseChat((s) => s.project);
  const pendingAsk = useCourseChat((s) => s.pendingAsk);
  const pendingPlan = useCourseChat((s) => s.pendingPlan);
  const planApplying = useCourseChat((s) => s.planApplying);
  const refreshCourseCount = useCourseChat((s) => s.refreshCourseCount);
  const loadSession = useCourseChat((s) => s.loadSession);
  const createSession = useCourseChat((s) => s.createSession);
  const removeMessage = useCourseChat((s) => s.deleteMessage);
  const { deleteMessage, deleting } = useMessageDeletion(listRef, activeId, (key) => removeMessage(key, activeId));
  const botOpen = useBotPanel((state) => state.open);
  const auxiliary = useBotPanel((state) => state.auxiliary);
  const setAuxiliary = useBotPanel((state) => state.setAuxiliary);
  const setBotOpen = useBotPanel((state) => state.setOpen);
  const send = useCourseChat((s) => s.send);
  const answerAsk = useCourseChat((s) => s.answerAsk);
  // ── 流式期间的输入（排队 / 插入）─────────────────────────────────────────
  /** 还没交出去的话（生成中投递的队列）。只在内存里，见 store 文件头第 3 条不变量 */
  const queued = useCourseChat((s) => s.queued);
  const removeQueued = useCourseChat((s) => s.removeQueued);
  const updateQueued = useCourseChat((s) => s.updateQueued);
  const clearQueue = useCourseChat((s) => s.clearQueue);
  const sendQueuedNow = useCourseChat((s) => s.sendQueuedNow);
  const confirmPlan = useCourseChat((s) => s.confirmPlan);
  const cancelPlan = useCourseChat((s) => s.cancelPlan);
  const retryMessage = useCourseChat((s) => s.retryMessage);
  const forkSession = useCourseChat((s) => s.forkSession);
  const widgetDark = useResolvedDark(useSettings((s) => s.theme));

  // 每次挂载都重新数一次课程：`courseCount` 是 bootstrap 时的快照，
  // 而「去课程库导入 → 切回对话页」是这里的常规动线，刷新晚了空状态会一直停在
  // 「先去导入课程」，哪怕库里已经有课了。
  useEffect(() => {
    void refreshCourseCount();
  }, [refreshCourseCount]);

  useEffect(() => {
    if (ready && activeId != null && !loaded) void loadSession(activeId);
  }, [ready, activeId, loaded, loadSession]);

  const onPlanConfirm = async () => {
    const result = await confirmPlan();
    if (result.error) toast.error(chatText('courseChat.handoutFailed', { message: result.error }));
  };

  /**
   * 从一条消息分叉出新会话（对话里的「分支」）。
   *
   * 传 `rowId` 而不是 `message.key`：库里认的是行 id，而 `key` 是视图层的临时键
   * （`stored-<id>` 只是它在历史回放时的形态）。
   */
  const onForkMessage = async (message: CourseChatMessage) => {
    const id = activeId;
    if (id == null || message.rowId == null) return;
    const newId = await forkSession(id, message.rowId);
    if (newId != null) toast.success(chatText('chatPanel.forkedToast'));
  };

  const CourseLink = useCallback(
    ({ href, children, ...props }: ComponentProps & { href?: string }) => {
      const target = href ?? '';
      if (target.startsWith('#source-image/')) return <MaterialImage href={target} label={children} linkOnly />;
      if (target.startsWith('#/player/')) {
        return (
          <a
            href={target}
            onClick={(event) => {
              event.preventDefault();
              navigate(target.slice(1));
            }}
          >
            {children}
          </a>
        );
      }
      return (
        <WebsiteLink {...props} href={target} target="_blank" rel="noreferrer">
          {children}
        </WebsiteLink>
      );
    },
    [navigate],
  );

  const lastMessage = messages[messages.length - 1];
  const virtualMessagesRef = useRef<VirtualMessagesHandle>(null);
  const scrollSignal = [
    messages.length,
    lastMessage?.key ?? '',
    lastMessage?.content.length ?? 0,
    lastMessage?.reasoning?.length ?? 0,
    lastMessage?.streaming ? 1 : 0,
    lastMessage?.tools?.length ?? 0,
    lastMessage?.hint ?? '',
    lastMessage?.ask ? `${lastMessage.ask.question}${lastMessage.ask.picked ?? ''}` : '',
    lastMessage?.folderPlan?.applied ?? '',
  ].join('|');
  const { pinIfSticking, pauseFollowing: navigateToQuestion, jumpToLatest } = useChatScroll(listRef, {
    sessionKey: activeId, historyReady: loaded, revision: scrollSignal, messages, virtualRef: virtualMessagesRef, jumpButtonRef: jumpBtnRef,
    onReachStart: () => {
      const state = useCourseChat.getState();
      if (!state.historyError) void state.loadOlder();
    },
  });
  useLayoutEffect(() => {
    const composer = composerWrapRef.current;
    const main = composer?.parentElement;
    if (!composer || !main) return;
    const measure = () => {
      const bounds = composer.getBoundingClientRect();
      const card = composer.querySelector('.course-chat__composer')?.getBoundingClientRect();
      main.style.setProperty('--chat-composer-height', `${bounds.height}px`);
      // Anchor the backdrop to the card, not the queue or attachment area above it.
      if (card) composer.style.setProperty('--chat-composer-blur-top', `${card.top - bounds.top + card.height / 2}px`);
      pinIfSticking();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    observer.observe(main);
    return () => observer.disconnect();
  }, [pinIfSticking]);

  /**
   * 课程库还在数的期间要不要出骨架。
   *
   * 实测这一步是本机 IndexedDB 的 count，量级 1ms，所以正常情况下
   * `courseCount == null` 只会存在一两帧 —— 这时**什么都不渲染**才是对的
   * （原先那句「正在读取课程库…」反而把一次不可感知的等待变成了一次可见的闪动）。
   * 只有真的慢（慢设备、主线程被长任务占住）才会越过阈值露出骨架。
   *
   * ## 「数不出来」的兜底
   *
   * `courseCount` 只可能由 `bootstrap()` / `refreshCourseCount()` 写入，两者都是
   * `db.videos.count()` —— 读失败时它**永远停在 `null`**。只按「骨架 / 什么都不渲染」两档走，
   * 那会让骨架永久停在屏幕上（或落成一屏空白），比原来「闪一下文案」严重得多。
   * 所以再挂一道 3 秒的长门：越过它就认为这次计数没指望了，按「通用助手」那套渲染 ——
   * 宁可退化成没课时的样子（用户至少还能用、还能点去导入），也不要一屏空白或一屏骨架。
   */
  const coursesStuck = useSkeletonGate(courseCount == null, { delayMs: 3000, minVisibleMs: 0 });
  /** 真正出骨架的条件：还在数 **且** 没到「数不出来」的兜底线 */
  const coursesLoading = useSkeletonGate(courseCount == null) && !coursesStuck;
  const welcomeReady = loaded && messages.length === 0 && !coursesLoading && (courseCount != null || coursesStuck);
  useLayoutEffect(() => {
    const block = welcomeRef.current;
    if (!welcomeReady || !block || welcomeEntrancePlayed) return;
    void block.offsetHeight;
    block.classList.add('is-shown');
    welcomeEntrancePlayed = true;
  }, [welcomeReady]);
  /** 顶栏标题跟着当前会话走：标题栏写死「课程助手」的话，用户在 Recent 里切了会话，
      顶栏毫无反应，分不清自己看的是哪一段对话。 */
  const activeSession = sessions.find((session) => session.id === activeId);
  // 草稿态的主页不显示标题；已有会话仍显示自己的标题。
  const activeTitle = messages.length > 0 ? activeSession?.title ?? chatText('courseChat.assistant') : '';
  /**
   * 本轮循环是否还活着（或卡片是否**从断点恢复**成了可答）：两张卡的 `active` 由
   * `pendingAsk` / `pendingPlan` 的 `messageKey` 是否对上这条消息决定。刷新后从库里读回的卡
   * 会被重新武装（`restored: true`），所以它**不是死的** —— 作答即从断点续跑，
   * 见 docs/plans/2026-10-16-ask-user-resume-design.md。只有「旧数据没有检查点」或
   * 「循环被中断」时，卡片才退化成只读。
   */
  const loopAlive = pendingAsk != null || pendingPlan != null;

  /**
   * 导出整个会话为 .md。
   *
   * 课程名传「课程库」而不是某门课：这个会话是**跨课程**的（助手自己挑上下文），
   * 写死成当前选中的那门课会在文件头留下一句假话。
   */
  const exportSession = async () => {
    if (messages.length === 0) return void toast.info(chatText('chatPanel.sessionEmpty'));
    const rows = activeId == null ? [] : await readChatHistory(activeId);
    const savedIds = new Set(rows.map((row) => row.id));
    const exportMessages = [
      ...rows.map((row) => ({ ...row, role: row.role === 'user' ? 'user' : 'ai' })),
      ...messages.filter((message) => !savedIds.has(message.rowId)),
    ];
    const markdown = buildSessionMarkdown({
      title: activeSession?.title ?? chatText('courseChat.newSession'),
      videoName: chatText('courseChat.material'),
      messages: exportMessages.map((message) => ({
        role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
        content: message.content,
        reasoning: message.reasoning,
      })),
    });
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = exportFileName(chatText('courseChat.material'), activeSession?.title ?? chatText('courseChat.newSession'));
    anchor.click();
    URL.revokeObjectURL(url);
    toast.success(chatText('chatPanel.exportedMarkdown'));
  };

  const renderCards = (message: CourseChatMessage) => (
    <>
      {message.folderPlan && (
        <FolderPlanCard
          plan={message.folderPlan}
          active={pendingPlan?.messageKey === message.key}
          restored={pendingPlan?.messageKey === message.key && !!pendingPlan?.restored}
          busy={planApplying && pendingPlan?.messageKey === message.key}
          onConfirm={() => void onPlanConfirm()}
          onCancel={() => void cancelPlan()}
        />
      )}
    </>
  );

  // Created once per root render, not once per virtualizer measurement. Default
  // memo compares this function too, so changed action closures are never hidden.
  const renderMessage = (message: CourseChatMessage, index: number) => {
              const user = message.role === 'user';
              /**
               * 「重新生成」只对**最后一条**完整回答成立：改历史中间的一步要用「分支」
               * （删掉它后面所有消息是一次不可见的批量删除，用户会看到一条会话凭空少一段）。
               * 判据与 store 的 `retryMessage` 一致，两边都挡一道。
               */
              const canRetry = !!message.interrupted || index === messages.length - 1;
              /**
               * 提问上的「重试」= 重新回答这句话，所以它只在**这条提问的答复就是最后一条**时成立
               * （提问后面必须紧跟一条回答，且那条回答在末尾）。判据与 store 的 `retryMessage` 一致，
               * 两边都挡一道。
               */
              const canRetryAsk =
                user && messages[index + 1]?.role === 'ai' && index === messages.length - 2;
              return (
                <article
                  key={message.key}
                  className={
                    (user
                      ? 'course-chat__message course-chat__message--user'
                      : 'course-chat__message course-chat__message--ai')
                    + (entering.has(message.key) ? ' t-msg-enter' : '')
                  }
                  data-error={message.error ? 'true' : undefined}
                  data-chat-message={message.key}
                >
                  {/* AI 侧不挂头像气泡：showcase 里助手的回答是**直接铺在正文流里**的，
                      加一个头像就把每条回答切成了「卡片」，长回答读起来很累。 */}
                  {user ? (
                    <UserMessageBubble message={message} busy={loading || deleting} canRetry={canRetryAsk}
                      onRetry={() => void retryMessage(message.key)} onFork={() => void onForkMessage(message)}
                      onDelete={() => void deleteMessage(message.key)} />
                  ) : (
                    <div className="course-chat__bubble course-chat__bubble--ai" data-dust-surface>
                      <>
                        {message.error && !message.streaming && (
                          <div className="course-chat__failed" data-testid="chat-answer-failed" role="alert">
                            <Sym name="error" aria-hidden="true" />
                            <span className="course-chat__failed-text">{displayChatFailure(message.content)}</span>
                            {isModelConfigError(message.content) && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="course-chat__failed-continue"
                                data-testid="chat-error-open-settings"
                                onPress={() => openSettings('models')}
                              >
                                {chatText('chat.openModelSettings')}
                              </Button>
                            )}
                            {canRetry && <Button
                              size="sm"
                              variant="ghost"
                              className="course-chat__failed-continue"
                              data-testid="chat-error-continue"
                              isDisabled={loading}
                              onPress={() => void retryMessage(message.key)}
                            >
                              {chatText('chatPanel.retry')}
                            </Button>}
                          </div>
                        )}
                        <ArtifactEditProvider rowId={message.rowId} content={message.content}
                          disabled={loading || !!message.streaming || !!message.error || !!message.interrupted || !!message.ask && !message.ask.picked}
                          onSaved={reflectArtifactEdit}>
                        <WebsiteCitations content={message.error ? '' : message.content} streaming={!!message.streaming}>
                        <WidgetMessage message={message} content={message.error ? '' : message.content} dark={widgetDark} rowId={message.rowId}
                          disabled={loading || !!message.streaming || !!message.error || !!message.interrupted || !!message.ask && !message.ask.picked}
                          onPrompt={(text) => void send(text)}>
                        {(markdown) => (
                          <ResponseTimeline message={message} content={markdown}
                            ask={message.ask && pendingAsk?.messageKey !== message.key ? (
                              <AskCard
                                key={message.key}
                                ask={message.ask}
                                messageKey={message.key}
                                active={false}
                                onPick={answerAsk}
                              />
                            ) : null}>
                          {(content, active) => <AssistantContent content={content} streaming={active}>
                            {(part, streaming) => <AnswerMarkdown content={part} streaming={streaming} link={CourseLink} />}
                          </AssistantContent>}
                          </ResponseTimeline>
                        )}
                        </WidgetMessage>
                        {message.widgetPreview && (
                           <WidgetStreamFrame html={message.widgetPreview.html} dark={widgetDark} status={chatText('chatPanel.generatingWidget')} />
                        )}
                        </WebsiteCitations>
                        </ArtifactEditProvider>
                        {message.attachments?.length ? <ChatPublishedFiles files={message.attachments} /> : null}
                        {!message.content && (message.ask || message.folderPlan) && <div aria-hidden="true" data-chat-answer-start="" />}
                        {/* 提问卡在 ResponseTimeline 里按提问 trace 落位：用户回应后的续跑正文与
                            思考链必须在卡片之后。目录方案卡仍在当前输出之后。 */}
                        {renderCards(message)}
                        {/* 操作行与来源都只在**这一轮写完**之后出现：流式进行中时正文还在变，
                            这两个块的计数与内容每一帧都不一样，闪得人没法读。 */}
                        {/* 中断提示条。正文里**不嵌**「回答中断：xxx」那句（与「已停止生成」
                            不同）—— 这半截内容要能当 assistant 前缀发给模型接着写，
                            正文里夹一句系统口吻的说明会污染它。中断由这条提示条表达。 */}
                        {!message.streaming && message.interrupted && message.key === latestInterruptedKey && (
                          <div className="course-chat__interrupted" data-testid="chat-interrupted">
                            <span className="course-chat__interrupted-text">
                              {chatText('chat.interrupted')}
                              {message.interruptReason ? `：${displayChatError(message.interruptReason)}` : ''}
                            </span>
                            <Button
                              size="sm"
                              variant="tertiary"
                              className="course-chat__interrupted-continue"
                              data-testid="chat-continue"
                              isDisabled={loading}
                              onPress={() => void retryMessage(message.key)}
                            >
                              {chatText('chat.continue')}
                            </Button>
                          </div>
                        )}
                        {!message.streaming && message.content && message.rowId != null && (
                          <MessageActions
                            content={message.content}
                            isUser={false}
                            busy={loading || deleting}
                            canRetry={canRetry}
                            /* 两种语义必须说得不一样，否则用户不知道点下去会得到什么 */
                            retryHint={message.interrupted ? chatText('courseChat.continueWriting') : chatText('chatPanel.regenerate')}
                            onRetry={() => void retryMessage(message.key)}
                            onFork={() => void onForkMessage(message)}
                            onExport={exportSession}
                            onDelete={() => void deleteMessage(message.key)}
                          />
                        )}
                        {!message.streaming && message.content && (
                          <SourceList sources={extractChatSources(message.content)} />
                        )}
                      </>
                    </div>
                  )}

                  {/* 提问的操作行**挂在气泡外面**（另起一行、右对齐）—— 复制这条提问 / 重新回答这句话 /
                      从这条提问分叉。塞回气泡里的话，悬停时那块底色会多长出一条图标行，
                      气泡本身跟着变形（见 MessageActions 的注释）。
                      还没落库的消息没有行可复制、也没有可重发的行，所以不显示。 */}
                  {user && !message.streaming && message.rowId != null && (
                    <MessageActions
                      content={message.content}
                      isUser
                      busy={loading || deleting}
                      canRetry={canRetryAsk}
                      retryHint={chatText('chatPanel.retryFull')}
                      onRetry={() => void retryMessage(message.key)}
                      onFork={() => void onForkMessage(message)}
                      onExport={exportSession}
                      onDelete={() => void deleteMessage(message.key)}
                    />
                  )}
                </article>
              );
  };

  return (
    <PageShell
      title={activeTitle}
      fill
      rootClassName="page-course-chat"
      actions={isNarrow ? (
        <Button
          isIconOnly
          variant="tertiary"
          className="page-shell__toolbar-button course-chat__new-chat"
          aria-label={chatText('courseChat.newSession')}
          data-testid="chat-new-session"
          data-kubai-trigger
          onPress={() => { void createSession(); }}
        >
          <SquarePen size="1em" trigger="parent" />
        </Button>
      ) : undefined}
      aside={{
        open: botOpen,
        onOpenChange: setBotOpen,
        label: auxiliary === 'plugins' ? chatText('courseChat.studyWidgets') : 'Bot',
        content: (
          <Suspense fallback={<div className="bot-center" aria-busy="true" />}>
            {auxiliary === 'plugins' ? <div className="plugin-panel"><header><Button variant="tertiary" onPress={() => setAuxiliary('bot')}>Bot</Button><Button variant="tertiary" onPress={() => setBotOpen(false)}>关闭组件</Button></header><PluginSlot name="chat.sidepanel" manage={false} projectFolderId={project?.folderId} conversation={activeId == null ? undefined : { kind: 'local-chat', id: String(activeId) }} /></div> : <BotPanel onClose={() => setBotOpen(false)} />}
          </Suspense>
        ),
      }}
    >
      {projectPickerOpen && <ChatProjectPicker key={activeId ?? 'draft'} value={project} onClose={() => setProjectPickerOpen(false)}
        onSelect={async selected => {
          if (useCourseChat.getState().activeId !== activeId) throw new Error(chatText('courseChat.sessionSwitched'));
          await useCourseChat.getState().setProject(selected);
        }} />}
      <div
        className={`course-chat t-stagger${welcomeEntrancePlayed ? ' is-shown' : ''}${loaded && messages.length === 0 ? ' course-chat--empty' : ''}`}
        ref={welcomeRef}
        data-testid="course-chat-page"
      >
        <section className="course-chat__main" aria-label={chatText('courseChat.chatAria')}>
          <div className="course-chat__timeline">
          <div className="course-chat__messages" ref={listRef} tabIndex={-1} data-testid="course-chat-messages">
            {!loaded && <ChatHistorySkeleton />}
            {loaded && messages.length === 0 && (
              <div className="course-chat__empty">
                {/* 空态里的标题、说明与快捷提问**都取决于库里有没有课**，
                    所以在 `courseCount` 到手之前一个字都不能写死 ——
                    写死的话先显示「有什么想聊的？」再翻成「问你的整个课程库」，
                    用户看到的是一次文案闪变（原先那句「正在读取课程库…」就是这个问题的补丁，
                    但补丁本身也会闪）。

                    三档：等超过阈值 → 出骨架；还在 200ms 宽限内 → 什么都不渲染；
                    读到了 → 真正的空态。另有 3 秒的超时兜底（`coursesStuck`），
                    免得「数不出来」变成一屏永久空白。 */}
                {coursesLoading ? (
                  <CourseCountSkeleton />
                ) : courseCount == null && !coursesStuck ? null : (
                  <div className="course-chat__welcome t-stagger-line">
                    <h2>{welcomeGreeting}</h2>
                  </div>
                )}
              </div>
            )}

            {messages.length > 0 && <div className="chat-history-loader" aria-live="polite">
              {hasOlder && loadingOlder ? <PendingReply label={chatText('chat.loadingEarlier')} /> : hasOlder && (
                <button type="button" onClick={() => void loadOlder()}>
                  {historyError ? chatText('chat.historyLoadFailed') : chatText('chat.loadEarlier')}
                </button>
              )}
            </div>}
            {messages.length > 0 && <VirtualMessages key={activeId} items={messages} scrollRef={listRef}
              ref={virtualMessagesRef} onResize={pinIfSticking} scrollPaddingStart={88}>{(item, slotIndex) => <MessageSubscription
                messageKey={item.key} index={slotIndex}>{renderMessage}</MessageSubscription>}</VirtualMessages>}
          </div>

          <ChatMessageNav key={activeId} messages={messages} scrollRef={listRef}
            virtualRef={virtualMessagesRef} onNavigate={navigateToQuestion} />
          </div>

          {/* 正文独占上行；底部添加入口固定在左，发送操作固定在右。
              队列只在有待发消息时出现；长问题仍可自动增高。 */}
          <div className="course-chat__composer-wrap" ref={composerWrapRef}>
            <div className="course-chat__composer-blur" aria-hidden="true">
              <span /><span /><span /><span />
            </div>
            <ChatSyncStatus key={activeId ?? 'draft'} />
            <ChatShellApproval key={`shell-${activeId ?? 'draft'}`} />
            {/* 回到底部：用户往上滚去读历史时，浮在输入卡正上方。
                默认隐藏，显隐由消息流的 scroll 监听直接写 `data-show`（见组件里的
                onScroll）—— 它每滚一下都在变，不挂 state、不带动整棵消息树重渲。
                不放进 JSX 声明 `data-show`：让 React 完全不碰这个属性，滚动时写的值
                才不会被下一次重渲抹掉。 */}
            <button
              type="button"
              ref={jumpBtnRef}
              className="course-chat__scroll-bottom"
              data-testid="chat-scroll-bottom"
              data-generating={loading && pendingAsk == null && pendingPlan == null ? 'true' : undefined}
              aria-label={loading && pendingAsk == null && pendingPlan == null ? chatText('courseChat.toBottomGenerating') : chatText('courseChat.toBottom')}
              onClick={jumpToLatest}
            >
              <Sym name="arrow_downward" />
            </button>
            {/* 排队条与输入卡同框、压在它正上方：两者是同一件事的两种状态
                （「已经排上的」与「正在打的」），分居两地会让用户以为队列
                是另一个功能区。队列为空时整条不渲染。 */}
            <QueueBar
              items={queued.filter(item => item.state !== 'uncertain')}
              onEdit={updateQueued}
              onRemove={removeQueued}
              onSendNow={(id) => void sendQueuedNow(id)}
              onClear={clearQueue}
            />
            {/* 只在尚未发送的会话显示；发送后保留项目归属，入口收进添加菜单。 */}
            {loaded && activeId == null && messages.length === 0 && !loading && !importDismissed && (
              <div className="course-chat__import" data-testid="chat-import-strip">
                <Button
                  className="course-chat__import-label"
                  variant="ghost"
                  onPress={() => setProjectPickerOpen(true)}
                  data-testid="chat-go-import"
                >
                  <Sym name="folder" aria-hidden="true" />
                  <span>{project ? projectDisplayName(project.name) : chatText('courseChat.pickProject')}</span>
                </Button>
                <Button
                  isIconOnly
                  className="course-chat__import-close"
                  variant="ghost"
                  aria-label={chatText('courseChat.closeProjectEntry')}
                  data-testid="chat-import-close"
                  onPress={() => {
                    setImportDismissed(true);
                    composerRef.current?.focus();
                  }}
                ><Sym name="close" /></Button>
              </div>
            )}
            <CourseChatInputRegion composerRef={composerRef} composerHoldRef={composerHoldRef}
              pinIfSticking={pinIfSticking} onSelectProject={() => setProjectPickerOpen(true)} />
          </div>
        </section>
      </div>
    </PageShell>
  );
}
