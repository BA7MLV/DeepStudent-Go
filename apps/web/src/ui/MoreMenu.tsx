import { type ReactNode } from 'react';
import { Button, Dropdown, cn } from '@heroui/react';
import { Sym } from './icons';
import { DismissOnPageScroll, useOverlayRoom } from './overlaySurface';

export interface MenuAction { key: string; label: string; icon: ReactNode; danger?: boolean; disabled?: boolean; onAction: () => void }

/**
 * 「…」菜单：不常用的操作收进一颗圆形按钮（HIG：More 按钮 + pull-down menu）。
 * 全应用只有这一份实现，聊天页、Bot 栏和项目页共用。
 *
 * 浮层走 `useOverlayRoom()`：让开顶栏与输入条、8px 间距、过高时在可用区内滚动；
 * `DismissOnPageScroll` 让它在页面滚动时收起（RAC 只看触发器子树里的滚动）。
 */
export function MoreMenu({ label, actions, testId, className, children }: { label: string; actions: MenuAction[]; testId?: string; className?: string; children?: ReactNode }) {
  const room = useOverlayRoom();
  if (!actions.length && !children) return null;
  return (
    <DismissOnPageScroll>
      <Dropdown>
        <Button isIconOnly variant="ghost" className={cn('rounded-full', className)} aria-label={label} data-testid={testId}>
          <Sym name="more_horiz" />
        </Button>
        <Dropdown.Popover placement="bottom end" {...room}>
          <Dropdown.Menu
            aria-label={label}
            disabledKeys={actions.filter(a => a.disabled).map(a => a.key)}
            onAction={(key) => actions.find(a => a.key === String(key))?.onAction()}
          >
            {actions.map(action => (
              <Dropdown.Item key={action.key} id={action.key} textValue={action.label} variant={action.danger ? 'danger' : undefined}>
                <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">{action.icon}</span>
                {action.label}
              </Dropdown.Item>
            ))}
            {children}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </DismissOnPageScroll>
  );
}
