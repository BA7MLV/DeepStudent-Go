import type { KubaiIconProps } from 'kubai-icons-react';
import Archive from 'kubai-icons-react/line/icons/archive';
import Bot from 'kubai-icons-react/line/icons/bot';
import CircleX from 'kubai-icons-react/line/icons/circle-x';
import GitFork from 'kubai-icons-react/line/icons/git-fork';
import Grid from 'kubai-icons-react/line/icons/grid';
import Home from 'kubai-icons-react/line/icons/home';
import Library from 'kubai-icons-react/line/icons/library';
import LogOut from 'kubai-icons-react/line/icons/log-out';
import Menu from 'kubai-icons-react/line/icons/menu';
import MessageSquare from 'kubai-icons-react/line/icons/message-square';
import MoreVertical from 'kubai-icons-react/line/icons/more-vertical';
import Pencil from 'kubai-icons-react/line/icons/pencil';
import Pin from 'kubai-icons-react/line/icons/pin';
import PinOff from 'kubai-icons-react/line/icons/pin-off';
import Puzzle from 'kubai-icons-react/line/icons/puzzle';
import Settings from 'kubai-icons-react/line/icons/settings';
import Sidebar from 'kubai-icons-react/line/icons/sidebar';
import Trash from 'kubai-icons-react/line/icons/trash';

// 只打包侧栏实际使用的线框字形，首帧无需等待单个图标加载。
const icons = {
  archive: Archive,
  bot: Bot,
  'circle-x': CircleX,
  'git-fork': GitFork,
  grid: Grid,
  home: Home,
  library: Library,
  'log-out': LogOut,
  menu: Menu,
  'message-square': MessageSquare,
  'more-vertical': MoreVertical,
  pencil: Pencil,
  pin: Pin,
  'pin-off': PinOff,
  puzzle: Puzzle,
  settings: Settings,
  sidebar: Sidebar,
  trash: Trash,
};

export type SidebarIconName = keyof typeof icons;

export interface SidebarIconProps extends Omit<KubaiIconProps, 'name'> {
  name: SidebarIconName;
}

export function SidebarIcon({ name, size = 20, trigger = 'parent', ...props }: SidebarIconProps) {
  const Icon = icons[name];
  return <Icon size={size} trigger={trigger} {...props} />;
}
