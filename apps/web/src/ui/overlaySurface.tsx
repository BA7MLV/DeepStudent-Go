/**
 * 全项目浮层统一入口（第 1 / 2 / 4 / 5 条的实现）。
 *
 * - `useOverlayRoom`：浮层的定位属性（可用区边界 + 8px 间距 + 16px 内边距），
 *   透传给 `Dropdown.Popover` / `Select.Popover` / `Popover.Content` /
 *   `Tooltip.Content` —— HeroUI 这几样都会把未知 props 原样交给 RAC。
 * - `<DismissOnPageScroll>`：页面滚动时收起浮层（RAC 只看触发器子树里的滚动）。
 *
 * 为什么不做成 Provider：HeroUI 的 `PopoverContent` 会再包一层它自己的
 * `PopoverContext`（只装 `slots`），把外层的定位属性整个盖掉 —— 实测无效。
 */
import { useEffect, useState } from 'react';
import { OVERLAY_OFFSET, OVERLAY_PADDING, overlayBoundary } from './overlayRoom';

export { DismissOnPageScroll } from './overlayDismiss';
export { overlayRoomRect, pointer, POINTER_GAP, POINTER_HYSTERESIS, triggerInRoom } from './overlayRoom';

/** 浮层与触发器之间的间距，导出给需要核对数值的调用点与测试。 */
export const OVERLAY_VALUES = { padding: OVERLAY_PADDING, offset: OVERLAY_OFFSET } as const;

/**
 * 浮层定位属性。调用点写成 `<Dropdown.Popover {...useOverlayRoom()}>`。
 *
 * 可用区面板是全局面板，所有浮层共用；这里只负责在它就位后触发一次重渲染。
 * 返回值仍是普通对象，既有调用点可以原样展开。
 */
export function useOverlayRoom(): {
  boundaryElement?: HTMLElement;
  containerPadding: number;
  offset: number;
  shouldFlip: true;
} {
  // 渲染期不碰 DOM：面板在 effect 里建，首帧只返回间距（浮层此时还没打开）
  const [room, setRoom] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (room?.isConnected) return;
    setRoom(overlayBoundary());
  }, [room]);
  return {
    ...(room ? { boundaryElement: room } : {}),
    // 边界面板本身已经让开 16px；再让 RAC 扣一次会离条 32px
    containerPadding: 0,
    offset: OVERLAY_OFFSET,
    shouldFlip: true,
  };
}
