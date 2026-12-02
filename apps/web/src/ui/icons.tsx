import type { ComponentType, SVGProps } from 'react';
import {
  Archive,
  ArchiveX,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  Bot,
  Bookmark,
  Brain,
  CalendarDays,
  Camera,
  ChartBar,
  Checkbox,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CirclePlus,
  Clock,
  CloudUpload,
  Code,
  Copy,
  Crop,
  Download,
  Equalizer,
  Eraser,
  Expand,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Flame,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Grip,
  Grid,
  Hand,
  History,
  Home,
  Image,
  ImagePlus,
  Info,
  Key,
  Keyboard,
  Library,
  Lightbulb,
  Link as LinkIcon,
  List,
  ListChecks,
  LogOut,
  Maximize,
  Menu,
  MessageCircle,
  MessageSquare,
  Messages,
  Mic,
  Minimize,
  MoreHorizontal,
  MoreVertical,
  Palette,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Play,
  Pointer,
  Puzzle,
  Redo,
  Search,
  Send,
  Server,
  Settings,
  ShieldCheck,
  Sidebar,
  Sliders,
  Sort,
  Sparkles,
  Square,
  Star,
  StarHalf,
  Subtitles,
  Sync,
  Terminal,
  TextCursor,
  TextSize,
  Theater,
  Toolbox,
  Trash,
  TriangleAlert,
  Tv,
  Undo,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'kubai-icons-react';
import {
  Check as LineCheck,
  PlayCircle as LinePlayCircle,
  UnfoldVertical as LineUnfoldVertical,
  Upload as LineUpload,
  X as LineX,
} from 'kubai-icons-react/line';
import { IconHighlight, IconKeyOff, IconFileTypePdf } from '@tabler/icons-react';

/**
 * 全站图标线宽。Kubai 分层图标不消费线宽，此值只喂给 line 回退图标与 Tabler 兜底
 * （播放器适配层 `player-icons.tsx` 也从这里取值）。
 */
export const ICON_STROKE = 1.75;

/** Sym 渲染的图标组件：Kubai 分层为主，少数 line 回退与 Tabler 兜底。 */
type SymIcon = ComponentType<Record<string, unknown>>;

/**
 * 图标名 → Kubai 分层组件的映射表。
 *
 * 沿用原来的 snake_case 名，业务组件不依赖图标库的命名。
 * 只静态导入实际使用的组件，避免把整套图标打进产物。
 * 回退规则：
 * - 分层集合没有纯图元（对勾 / 裸 X / 上传箭头等），且应用依赖其描边形态的
 *   `check` / `close` / `upload` / `unfold_more` / `play_circle` 用 line 风格渲染；
 * - `highlighter` / `key_off` / `picture_as_pdf` 在 Kubai 里没有语义对应，保留 Tabler。
 */
const ICONS: Record<string, SymIcon> = {
  add: CirclePlus,
  attach_file: Paperclip,
  add_photo_alternate: ImagePlus,
  /** 会话归档（侧栏 Recent 的行尾菜单） */
  archive: Archive,
  /** 从归档里恢复（设置 → 数据 → 已归档会话）；Kubai 用「从归档移除」的 X 徽标表达同一动作 */
  archive_restore: ArchiveX,
  restore_from_trash: ArchiveX,
  auto_awesome: Sparkles,
  logout: LogOut,
  arrow_back: ArrowLeft,
  /** 向下：对话页「回到底部」。与 `arrow_upward`（发送）成对，一个把内容递上去、一个把人拉回最新 */
  arrow_downward: ArrowDown,
  arrow_upward: ArrowUp,
  article: FileText,
  bar_chart: ChartBar,
  calendar_month: CalendarDays,
  chat: MessageCircle,
  chat_bubble: MessageSquare,
  /** 分层集合没有纯对勾；SuccessCheck 的描边生长动画依赖 stroke path，走 line 风格 */
  check: LineCheck,
  check_circle: CircleCheck,
  chevron_left: ChevronLeft,
  chevron_right: ChevronRight,
  chevron_up: ChevronUp,
  /** 分层集合没有裸 X；密集消息行的关闭按钮依赖细十字的视觉重量，走 line 风格 */
  close: LineX,
  cloud_upload: CloudUpload,
  code: Code,
  terminal: Terminal,
  comment: MessageSquare,
  content_copy: Copy,
  create_new_folder: FolderPlus,
  crop_free: Crop,
  delete: Trash,
  description: FileText,
  dns: Server,
  download: Download,
  drag_indicator: Grip,
  edit: Pencil,
  eraser: Eraser,
  error: CircleAlert,
  extension: Puzzle,
  folder: Folder,
  folder_open: FolderOpen,
  format_size: TextSize,
  forum: Messages,
  fullscreen: Maximize,
  fullscreen_exit: Minimize,
  graphic_eq: Equalizer,
  grid_view: Grid,
  help: CircleHelp,
  /** Kubai 没有荧光笔图标，保留 Tabler 描边版本 */
  highlighter: IconHighlight,
  home: Home,
  image: Image,
  info: Info,
  /** 从断点恢复的提问卡（刷新后重新武装）：顺时针回头的表盘，表示「接着上次」 */
  history: History,
  key: Key,
  /** Kubai 没有「钥匙划掉」图标，保留 Tabler 描边版本 */
  key_off: IconKeyOff,
  keyboard: Keyboard,
  keyboard_arrow_down: ChevronDown,
  lightbulb: Lightbulb,
  link: LinkIcon,
  list: List,
  local_fire_department: Flame,
  menu: Menu,
  mic: Mic,
  more_vert: MoreVertical,
  /** 横向省略号：消息操作行里的「更多」用横排（竖排是列表行尾的惯例，这里是动作行） */
  more_horiz: MoreHorizontal,
  /** 来源：回答引用了哪门课、引到哪一处 */
  bookmark: Bookmark,
  neurology: Brain,
  account_tree: GitBranch,
  open_in_full: Expand,
  open_in_new: ExternalLink,
  /** 顶栏的侧栏折叠开关 */
  panel_left: Sidebar,
  /** 从某条消息分叉出一条新会话（对话消息操作行 / Recent 行尾菜单） */
  fork: GitFork,
  photo_camera: Camera,
  /** Kubai 没有专门的 PDF 文件图标，保留 Tabler 描边版本 */
  picture_as_pdf: IconFileTypePdf,
  /** 置顶会话 */
  pin: Pin,
  /** 取消置顶 */
  pin_off: PinOff,
  play: Play,
  /** 分层集合没有圆圈播放键；缩略图上的播放按钮需要细描边的轻量感，走 line 风格 */
  play_circle: LinePlayCircle,
  pointer: Pointer,
  pan_tool: Hand,
  redo: Redo,
  /**
   * 排队（流式期间的「排队 / 插入」切换、排队条标题）。
   *
   * 用时钟而不是清单：排队这个词在界面上的意思是「等一会儿」，等待的意象比清单更准 ——
   * 清单（list_checks）在这个库里已经被 `toc` / `quiz` 占了，再占一个会撞车。
   */
  schedule: Clock,
  /**
   * 插入 / 立即投递（排队条的「插队」键、插入模式的意象）。
   * 闪电表示「不等了、现在就插进去」，与排队的时钟正好是一对反面。
   */
  bolt: Zap,
  /**
   * 「工具」：会话里的工具链（agent 这一轮调了哪些工具）。
   *
   * 用工具箱而不是齿轮：`settings` 已经是齿轮，而齿轮在这个应用里**特指设置入口** ——
   * 让它同时表示「调过工具」会让用户以为那条消息能点开设置。
   */
  build: Toolbox,
  quiz: Checkbox,
  refresh: Sync,
  search: Search,
  send: Send,
  settings: Settings,
  smart_toy: Bot,
  sort: Sort,
  star: Star,
  star_half: StarHalf,
  style: Palette,
  stop: Square,
  subtitles: Subtitles,
  swap_horiz: ArrowLeftRight,
  text_cursor: TextCursor,
  theater: Theater,
  theater_exit: Tv,
  toc: ListChecks,
  tune: Sliders,
  /**
   * 上下双箭头：**只有它一个**要「既可能向上也可能向下」的语义 ——
   * 思考链的中间态（思考中，展开/收起都值得动，箭头不该倒向某一侧）。
   * 分层集合没有这个图元，走 line 风格。
   *
   * 不能复用 `keyboard_arrow_down`，否则「思考中」和「已完成」无法区分。
   */
  unfold_more: LineUnfoldVertical,
  undo: Undo,
  /** 分层集合没有裸上传箭头（cloud-upload 已被 `cloud_upload` 占用），走 line 风格 */
  upload: LineUpload,
  verified: ShieldCheck,
  video_library: Library,
  visibility: Eye,
  visibility_off: EyeOff,
  warning: TriangleAlert,
  zoom_in: ZoomIn,
  zoom_out: ZoomOut,
};

/** 支持实心表达（Kubai 分层的 soft 变体：抬升的填充、加深的轮廓）的图标名。 */
const FILLED_ICONS = new Set(['star', 'star_half', 'play', 'image', 'folder', 'mic', 'stop', 'pin']);

/** 走 line 风格的图标名（分层集合缺失的图元），仍消费线宽。 */
const LINE_ICONS = new Set(['check', 'close', 'upload', 'unfold_more', 'play_circle']);

/** 仍走 Tabler 组件的图标名，props 形状与前两者都不同。 */
const TABLER_ICONS = new Set(['highlighter', 'key_off', 'picture_as_pdf']);

/** 全库可用的图标名。`Sym name` 的自动补全靠它。 */
export type SymbolName = keyof typeof ICONS;

export const SYMBOL_NAMES = Object.keys(ICONS) as SymbolName[];

/**
 * 图标名入参类型：已知名字给自动补全，同时宽容任意字符串
 * （外部配置里写错名字时不该被类型系统拦下 —— 运行时会给出警告并渲染空）。
 */
export type SymNameInput = SymbolName | (string & {});

export interface SymProps extends Omit<SVGProps<SVGSVGElement>, 'name' | 'ref' | 'stroke' | 'fill'> {
  name: SymNameInput;
  /**
   * 使用实心变体；未登记实心版本的图标保持描边。
   * 导航的选中态仍由 ListBox.Item 的 `data-selected` 表达，不依赖实心图标。
   */
  filled?: boolean;
  className?: string;
  style?: React.CSSProperties;
  /** 需要被读屏播报时才设 false */
  decorative?: boolean;
  /** 覆盖尺寸（默认跟随字号，1em） */
  size?: number | string;
}

/**
 * 业务统一使用的图标组件。
 *
 * 用法：
 * ```tsx
 * <Sym name="forum" />                      // 描边
 * <Sym name="star" filled />                 // 有 fill 变体的图标走实心
 * <Sym name="add" className="size-5" />      // 尺寸用 Tailwind 类控制
 * ```
 *
 * 设计要点：
 * 1. **纯 SVG 组件**，不依赖图标字体 / Web Components 运行时，可放进任何 HeroUI 组件的 children；
 * 2. 尺寸默认 `1em` —— 跟随所在处的字号，按钮里不用再单独给类；
 * 3. `aria-hidden` 默认 true：图标几乎总是伴随可见文字或 aria-label 出现；
 * 4. 尺寸**始终**输出 `1em` 兜底（见下方注释）：表现属性排在 CSS 之后，
 *    所以 `className` 里的 `size-5` 照样赢，而没写尺寸的类名不会炸成 300×150。
 */
export function Sym({ name, filled = false, className, style, decorative = true, size, ...svgProps }: SymProps) {
  // 宽容 kebab-case 写法（create-new-folder ≡ create_new_folder）
  const normalizedName = name.replace(/-/g, '_');
  const Icon = ICONS[normalizedName];
  if (!Icon) {
    if (import.meta.env.DEV) {
      console.warn(`[Sym] 未知图标 "${name}"，请先加入 src/ui/icons.tsx 的 ICONS 表`);
    }
    return null;
  }
  /**
   * 尺寸只有一条路径：把 `1em` 作为**兜底值**写进 width/height 属性。
   *
   * ⚠️ 曾在这里写的是「传了 className 就不给尺寸，交给类名」，理由是怕两条规则打架。
   * 这个理由是错的：SVG 的 width/height 是**表现属性**，在 CSS 层叠里排在所有作者
   * 样式之后，所以类名永远赢（实测 `.size-5` → 20×20、`.font-sized{font-size:40px}`
   * → 40×40，两者都不受属性影响）。
   *
   * 代价却是实打实的：不给兜底时 SVG 会退化成「替换元素固有尺寸」（300×150 量级），
   * 在纵向 flex 里还会被拉成整屏 —— 库页的投放区图标就是这么炸的，
   * `font-size: 40px` 对 SVG 完全无效，那颗云朵撑到了 1094×1094，
   * 把「导入课程与资料」压成了右侧一列单字（见 scripts/probe-icons.mjs）。
   *
   * `1em` 正是本组件文档里承诺的默认值：跟随所在处的字号。
   * 于是那些只写了 `font-size` 的老类名（图标字体时代的写法）也一并修好了。
   */
  const dimension = size ?? '1em';
  const isTabler = TABLER_ICONS.has(normalizedName);
  const isLine = LINE_ICONS.has(normalizedName);
  return (
    <Icon
      {...svgProps}
      className={className}
      style={style}
      size={dimension}
      {...(isTabler
        ? { stroke: ICON_STROKE }
        : isLine
          ? { strokeWidth: ICON_STROKE }
          : { variant: filled && FILLED_ICONS.has(normalizedName) ? 'soft' : undefined })}
      aria-hidden={decorative ? true : undefined}
      focusable="false"
    />
  );
}
