import { useState, type ReactNode } from 'react';
import { Tooltip } from '@heroui/react';
import { DismissOnPageScroll, useOverlayRoom } from './overlaySurface';

/**
 * 提示气泡的八个方位（四正 + 四角）。
 *
 * 原来只开放上/下/左/右四个正方向，贴边时只能靠 RAC 平移，箭头又没开，
 * 「箭头始终指向触发器」这件事根本不成立。现在按可用空间选方位，
 * 四个角（`top start` 等）让宽内容能沿长边铺开。
 */
export type HintPlacement =
  | 'top' | 'bottom' | 'left' | 'right'
  | 'top start' | 'top end' | 'bottom start' | 'bottom end';

interface HintProps {
  /** 完整内容：截断的名称、状态解释或统计口径 */
  content: ReactNode;
  children: ReactNode;
  className?: string;
  placement?: HintPlacement;
  /** 首次出现稍慢，键盘 / 触屏立即反馈 */
  delay?: number;
  /** 显示指向触发器的小箭头。带箭头的提示保持 8px 间距，箭头始终对着触发器。 */
  showArrow?: boolean;
  testId?: string;
}

const OPPOSITE: Record<string, HintPlacement> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
  'top start': 'bottom start',
  'top end': 'bottom end',
  'bottom start': 'top start',
  'bottom end': 'top end',
};

/**
 * 纯文字说明气泡。
 *
 * 只用于「看见但读不全」的信息：截断名称、状态原因、统计口径。
 * 里面不放按钮或链接 —— 要操作就用 Popover / Dropdown。
 * 触发元素进入 Tab 序列，聚焦即可读；触屏点一下也能看到。
 *
 * 浮层走 `useOverlayRoom()`：让开顶栏与输入条后的可用区内翻转、平移，
 * 内容再长也只压到可用区并在内部滚动（RAC 的 maxHeight）。
 */
export function Hint({ content, children, className, placement = 'top', delay = 500, showArrow = false, testId }: HintProps) {
  const [open, setOpen] = useState(false);
  const room = useOverlayRoom();
  return (
    <DismissOnPageScroll>
      <Tooltip delay={delay} closeDelay={100} isOpen={open} onOpenChange={setOpen}>
        <Tooltip.Trigger<'span'>
          render={(props) => (
            <span {...props} className={className} tabIndex={0} data-testid={testId}
              onPointerUp={(event) => {
                props.onPointerUp?.(event);
                if (event.pointerType === 'touch') setOpen(value => !value);
              }}>
              {children}
            </span>
          )}
        />
        {/* RAC 在可用区内翻转、平移、压高度；8px 间距与 16px 内边距来自 room */}
        <Tooltip.Content {...room} placement={placement} showArrow={showArrow}>
          {content}
        </Tooltip.Content>
      </Tooltip>
    </DismissOnPageScroll>
  );
}

/** 供需要「按空间选方位」的自绘浮层复用。 */
export function oppositePlacement(placement: HintPlacement): HintPlacement {
  return OPPOSITE[placement] ?? 'bottom';
}
