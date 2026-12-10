import type { KubaiIconProps } from 'kubai-icons-react';
import { DynamicIcon } from 'kubai-icons-react/dynamic';

/** 侧栏允许使用的 Kubai 图标名；其他界面继续统一走 `Sym` 的 Tabler 图标。 */
export type SidebarIconName =
  | 'archive'
  | 'bot'
  | 'circle-x'
  | 'git-fork'
  | 'grid'
  | 'home'
  | 'library'
  | 'log-out'
  | 'menu'
  | 'message-square'
  | 'more-vertical'
  | 'pencil'
  | 'pin'
  | 'pin-off'
  | 'puzzle'
  | 'settings'
  | 'sidebar'
  | 'trash';

export interface SidebarIconProps extends Omit<KubaiIconProps, 'name'> {
  name: SidebarIconName;
}

/**
 * 侧栏专用的动态 Kubai 图标。
 *
 * 使用 DynamicIcon 是刻意的：侧栏会按实际出现的图标按需加载，Kubai 自带的 hover
 * 动效也只在侧栏生效，不把动画和分层字形带进页面正文。
 */
export function SidebarIcon({ name, size = 20, trigger = 'hover', ...props }: SidebarIconProps) {
  return <DynamicIcon name={name} size={size} trigger={trigger} {...props} />;
}
