/**
 * 浮层专用的滚动关闭器：包在任意 HeroUI 浮层组件外层，接管「页面滚动就收起」。
 *
 * ## 为什么不读 RAC 的 state
 *
 * HeroUI 把开关状态藏在各弹层自己的 context 里（`Dropdown` 是 `MenuTrigger`、
 * `Tooltip` 是 `TooltipTriggerStateContext` ……），而这些 Popover 组件也不接受
 * `onClose`。要逐层对表等于把 HeroUI 的内部结构抄进项目。
 *
 * 这里改看 DOM：浮层挂在 portal 里，根节点带 `data-overlay-popup`（调用方传的）。
 * 收起时点浮层里 RAC 自己渲染的 `DismissButton` —— 那是它公开的关闭控件，
 * 焦点归还、子菜单收起、`isKeyboardDismissDisabled` 的语义全都照常，
 * 不是伪造一个 Escape 键。
 *
 * ## 为什么订阅是共享的
 *
 * 全项目有几十个提示 / 菜单，每个挂一份 `document` 滚动监听既浪费也不便
 * 统一判断。这里只在第一个使用者出现时挂一次，没人用时拆掉。
 */
import { useEffect, type ReactNode } from 'react';
import { pointer } from './overlayRoom';

const POPUP = '[data-overlay-popup]';

let subscribers = 0;
let listening = false;
let frameId = 0;

function pointerInsidePopup(): boolean {
  if (!Number.isFinite(pointer.x)) return false;
  const hit = document.elementFromPoint(pointer.x, pointer.y);
  return !!hit?.closest(POPUP);
}

function openPopups(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(POPUP)].filter((el) => !el.hasAttribute('data-exiting'));
}

/**
 * RAC 在每个浮层首尾各放一个视觉隐藏的 `DismissButton`：结构固定为
 * 「浮层根节点的直接子 div，里面一个视觉隐藏的 button」。点它等同于
 * 浮层自己的关闭动作（`state.close()`），不是伪造按键。
 */
function dismissPopup(popup: HTMLElement): void {
  const wrapper = popup.firstElementChild;
  wrapper?.querySelector<HTMLButtonElement>('button')?.click();
}

function check(): void {
  frameId = 0;
  const popups = openPopups();
  if (!popups.length || pointerInsidePopup()) return;
  popups.forEach(dismissPopup);
}

function onScroll(): void {
  if (frameId) return;
  frameId = requestAnimationFrame(check);
}

function listen(): void {
  if (listening) return;
  listening = true;
  // 捕获阶段：内层滚动区的 scroll 不冒泡到 window，但会经过捕获路径
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
}

function unlisten(): void {
  if (!listening) return;
  listening = false;
  document.removeEventListener('scroll', onScroll, { capture: true });
  if (frameId) cancelAnimationFrame(frameId);
  frameId = 0;
}

/**
 * 页面滚动时关掉打开的浮层。包在需要被收起的浮层外层即可。
 *
 * 指针在浮层内时不动（菜单自己的列表滚动是正常操作）；没有指针（键盘 /
 * 触屏）时，任何一个滚动都意味着锚点不再可靠。
 */
export function DismissOnPageScroll({ children }: { children: ReactNode }) {
  useEffect(() => {
    subscribers += 1;
    listen();
    return () => {
      subscribers -= 1;
      if (subscribers === 0) unlisten();
    };
  }, []);
  // 返回 Fragment：不多一层包裹，布局里当作不存在
  return <>{children}</>;
}
