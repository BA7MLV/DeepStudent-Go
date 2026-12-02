/**
 * 对话框正文（第 3 条）：唯一滚动的区域，两端带随滚动显隐的 1px 分隔线。
 *
 * ## 规矩
 *
 * - 对话框最高只到窗口上下各 16px（`MODAL_CONTAINER_CLASS` 的 `p-4`）；
 * - 标题栏与按钮栏不动，只有中间这段滚；
 * - 正文滚过标题栏下沿时那里出现一条 1px 线，没滚到底时底端也有一条 ——
 *   这是「上下还有内容」的唯一视觉信号。
 *
 * ## 为什么包一层而不是给每处 `Modal.Body` 加 ref
 *
 * 项目里有二十多个对话框，逐个加 `useRef` + `useEffect` 既啰嗦又容易漏。
 * 这里把「挂 ref、听 scroll、保持 HeroUI 的插槽类名」收在一处，
 * 调用点只把 `<Modal.Body>` 换成 `<DialogBody>`，其余写法不变。
 *
 * 为什么不用 `animation-timeline: scroll()` / `scroll-state`：两者在 Safari
 * 上还没普及，而这个应用随时可能跑在 Safari 里。滚动监听只在对话框打开
 * 期间存在，开销可忽略。
 */
import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { Modal } from '@heroui/react';

type Props = Omit<ComponentProps<typeof Modal.Body>, 'children'> & { children: ReactNode };

export function DialogBody({ className, children, ...props }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const sync = () => {
      const max = node.scrollHeight - node.clientHeight;
      // 1px 容差：缩放与小数像素下 scrollTop 不会精确落到边界
      node.dataset.scrolledTop = node.scrollTop > 1 ? 'true' : 'false';
      node.dataset.scrolledBottom = max - node.scrollTop > 1 ? 'true' : 'false';
    };
    sync();
    node.addEventListener('scroll', sync, { passive: true });
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => {
      node.removeEventListener('scroll', sync);
      observer.disconnect();
    };
  }, []);
  return (
    <Modal.Body ref={ref} className={`dialog-body${className ? ` ${className}` : ''}`} {...props}>
      {children}
    </Modal.Body>
  );
}
