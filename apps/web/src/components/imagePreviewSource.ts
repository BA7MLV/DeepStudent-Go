let sourceEl: HTMLElement | null = null;
let sourceRect: DOMRect | null = null;
let sourcePoint: { x: number; y: number } | null = null;

/** 打开大图前，在触发元素（缩略图）上调用：预览弹层会从它的位置长出来。 */
export function markImagePreviewSource(el: Element | EventTarget | null, point?: { x: number; y: number }): void {
  sourceEl = el instanceof HTMLElement ? el : null;
  sourceRect = sourceEl?.getBoundingClientRect() ?? null;
  sourcePoint = point ?? (sourceRect ? { x: sourceRect.left + sourceRect.width / 2, y: sourceRect.top + sourceRect.height / 2 } : null);
}

/** 源只消费一次；退场重新测量尚在视口内的缩略图，不追向已卸载的节点。 */
export function takeImagePreviewSource() {
  const source = { element: sourceEl, rect: sourceRect, point: sourcePoint };
  sourceEl = null;
  sourceRect = null;
  sourcePoint = null;
  return source;
}

export function markImagePreviewPress(event: { target: Element; x: number; y: number; pointerType: string }): void {
  const rect = event.target.getBoundingClientRect();
  markImagePreviewSource(event.target, event.pointerType === 'keyboard' || event.pointerType === 'virtual'
    ? undefined : { x: rect.left + event.x, y: rect.top + event.y });
}
