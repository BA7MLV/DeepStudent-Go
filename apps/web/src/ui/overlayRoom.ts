/**
 * 浮层「可用区」—— 全项目共用的一组几何常量、一次测量，以及「页面滚动就收起」。
 *
 * ## 为什么需要它
 *
 * React Aria 的位置引擎（`useOverlayPosition`）只认 `boundaryElement` 与
 * `containerPadding`。默认边界是 `document.body` 与视觉视口 —— 也就是说
 * **顶栏和输入条在它眼里根本不存在**，浮层会理直气壮地叠到它们上面。
 *
 * 本项目的固定条不是 `position: fixed`，而是页面内的 `absolute`：
 * - 顶栏 `<header data-testid="top-app-bar">`：`absolute top-0 z-[5]`；
 * - 聊天输入条 `.course-chat__composer-wrap`：`absolute inset auto 0 0 z-4`；
 * - 聊天吸顶标题 `.chat-sticky-header.chat-sticky-overlay`：`absolute z-3`，
 *   属于内容层，浮层应该**盖住**它而不是让开它。
 *
 * 所以不能直接拿 body 当边界。这里把「实色、不透明、压住内容」的那两条量出来，
 * 合成一个隐形面板交给 RAC：RAC 在它里面翻转、平移、压高度。
 *
 * ## 为什么面板已经扣过 16px
 *
 * RAC 的 `containerPadding` 会在边界里再让一圈，而它计算可用高度时还会再扣
 * 一次 `offset` 与边距。实测下来：面板直接给出**已扣 16px 的内沿**、
 * `containerPadding` 传 0，菜单才真正贴着可用区下沿（见 `verify` 脚本）。
 *
 * ## 为什么页面滚动要单独补
 *
 * RAC 的 `useCloseOnScroll` 只在「被滚动的元素是触发器的后代」时才关闭。
 * 本项目在大页面上滚的是**内层滚动区**（消息列表、设置正文、抽屉），窗口
 * 本身不动，固定在外壳里的触发器永远收不到那个 scroll。这里补一条：
 * 任何滚动里，只要指针不在浮层里，就关。
 */
import { useCallback, useEffect, useState } from 'react';

/** 窗口四边至少留出的空间。所有浮层共用这个数。 */
export const OVERLAY_PADDING = 16;
/** 浮层与触发器之间的间距。 */
export const OVERLAY_OFFSET = 8;
/** 跟随指针的浮层离光标多远。 */
export const POINTER_GAP = 16;
/** 浮层因贴边翻身后，指针要再走进多少才允许它翻回来。 */
export const POINTER_HYSTERESIS = 24;

const TOP_BAR = '[data-testid="top-app-bar"]';
const COMPOSER = '.course-chat__composer-wrap';
const POPUP = '[data-overlay-popup]';

let panel: HTMLElement | null = null;
let topBar: HTMLElement | null = null;
let composer: HTMLElement | null = null;
let frame = 0;
let resizeWatch: ResizeObserver | null = null;
let barWatch: MutationObserver | null = null;
let wired = false;

/** 最近一次指针位置。跟随指针的浮层与「指针是否在浮层里」都用它。 */
export const pointer = { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY };

function onPointerMove(event: PointerEvent): void {
  pointer.x = event.clientX;
  pointer.y = event.clientY;
}

function ensureWired(): void {
  if (wired) return;
  wired = true;
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
}

function schedule(): void {
  if (frame) return;
  frame = requestAnimationFrame(layout);
}

function barBottom(): number {
  const vh = window.innerHeight;
  return topBar ? Math.min(vh, Math.max(0, topBar.getBoundingClientRect().bottom)) : 0;
}

function composerTop(): number {
  const vh = window.innerHeight;
  const rect = composer?.getBoundingClientRect();
  // 输入条可能不在当前页，或因屏幕键盘不在视口内
  if (!rect || rect.height === 0 || rect.top >= vh || rect.bottom <= 0) return vh;
  return Math.max(barBottom(), rect.top);
}

function layout(): void {
  frame = 0;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = OVERLAY_PADDING;
  const top = Math.min(vh, barBottom() + pad);
  const bottom = Math.max(top, composerTop() - pad);
  if (panel) {
    panel.style.left = `${pad}px`;
    panel.style.width = `${Math.max(0, vw - pad * 2)}px`;
    panel.style.top = `${top}px`;
    panel.style.height = `${Math.max(0, bottom - top)}px`;
  }
  // 纯 CSS 浮层（CascadeMenu 等）与移动端贴底条共用同一组数字
  const root = document.documentElement;
  root.style.setProperty('--overlay-room-top', `${barBottom()}px`);
  root.style.setProperty('--overlay-room-bottom', `${Math.max(0, vh - composerTop())}px`);
  root.style.setProperty('--overlay-room-pad', `${pad}px`);
}

/**
 * 顶栏 / 输入条可能整页不存在（换路由、空态），也可能之后才挂上。
 * ResizeObserver 接住自身高度，MutationObserver 接住被替换。
 */
function observeBars(): void {
  const nextTop = document.querySelector<HTMLElement>(TOP_BAR);
  const nextComposer = document.querySelector<HTMLElement>(COMPOSER);
  if (resizeWatch) {
    if (nextTop && nextTop !== topBar) {
      if (topBar) resizeWatch.unobserve(topBar);
      topBar = nextTop;
      resizeWatch.observe(topBar);
      schedule();
    }
    if (nextComposer && nextComposer !== composer) {
      if (composer) resizeWatch.unobserve(composer);
      composer = nextComposer;
      resizeWatch.observe(composer);
      schedule();
    }
    return;
  }
  topBar = nextTop;
  composer = nextComposer;
  resizeWatch = new ResizeObserver(schedule);
  if (topBar) resizeWatch.observe(topBar);
  if (composer) resizeWatch.observe(composer);
  barWatch = new MutationObserver(() => {
    if (!topBar?.isConnected || !composer?.isConnected) observeBars();
  });
  barWatch.observe(document.body, { childList: true, subtree: true });
}

/**
 * 可用区边界元素。浮层把它作为 React Aria 的 `boundaryElement`。
 * 可重复调用：返回同一节点，并在每次调用时重新认一下顶栏 / 输入条。
 */
export function overlayBoundary(): HTMLElement {
  ensureWired();
  if (!panel?.isConnected) {
    panel = document.createElement('div');
    panel.id = 'overlay-room';
    panel.setAttribute('data-react-aria-top-layer', '');
    panel.setAttribute('aria-hidden', 'true');
    panel.style.cssText = 'position:fixed;z-index:0;pointer-events:none;visibility:hidden';
    document.body.append(panel);
  }
  observeBars();
  layout();
  return panel;
}

/** 可用区矩形：已扣 16px 内边距，自绘浮层可直接用它定位。 */
export function overlayRoomRect(): { top: number; left: number; right: number; bottom: number } {
  const vw = window.innerWidth;
  const pad = OVERLAY_PADDING;
  return { top: barBottom() + pad, left: pad, right: vw - pad, bottom: composerTop() - pad };
}

/**
 * 交给 React Aria 浮层的定位属性（`Dropdown.Popover`、`Popover.Content`、
 * `Select.Popover`、`Tooltip.Content` 都原样透传未知 props 给 RAC 的 `Popover`）。
 */
export function useOverlayRoomProps(): {
  boundaryElement?: HTMLElement;
  containerPadding: number;
  offset: number;
  shouldFlip: true;
} {
  const [room, setRoom] = useState<HTMLElement | null>(null);
  useEffect(() => { setRoom(overlayBoundary()); }, []);
  return {
    ...(room ? { boundaryElement: room } : {}),
    // 面板本身已经让开 16px，再让 RAC 扣一次会离条 32px
    containerPadding: 0,
    offset: OVERLAY_OFFSET,
    shouldFlip: true,
  };
}

/** 指针是否落在任意已打开的浮层里（菜单自己的列表滚动不能把它关掉）。 */
function pointerInsidePopup(): boolean {
  if (!Number.isFinite(pointer.x)) return false;
  const hit = document.elementFromPoint(pointer.x, pointer.y);
  return !!hit?.closest(POPUP);
}

/** 触发元素是否仍露在可用区里（没缩到顶栏下面、也没被输入条盖住）。 */
export function triggerInRoom(element: Element | null | undefined): boolean {
  if (!element) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const room = overlayRoomRect();
  return rect.bottom > room.top && rect.top < room.bottom;
}

/**
 * 页面滚动时收起浮层；锚点滚出可用区也收起。
 *
 * 指针在浮层内时不动（菜单内部的滚动是正常操作）；没有指针（键盘 /
 * 触屏）时，任何一个滚动都意味着锚点不再可靠。
 */
export function useOverlayDismiss(
  isOpen: boolean,
  onClose: () => void,
  triggerRef?: React.RefObject<Element | null>,
): void {
  const closeRef = useCallback(onClose, [onClose]);
  useEffect(() => {
    if (!isOpen) return;
    ensureWired();
    let frameId = 0;
    const check = () => {
      frameId = 0;
      if (triggerRef?.current && !triggerInRoom(triggerRef.current)) {
        closeRef();
        return;
      }
      if (!pointerInsidePopup()) closeRef();
    };
    const onScroll = () => {
      if (frameId) return;
      frameId = requestAnimationFrame(check);
    };
    // 捕获阶段：内层滚动区的 scroll 不冒泡到 window，但会经过捕获路径
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frameId);
      document.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [isOpen, triggerRef, closeRef]);
}
