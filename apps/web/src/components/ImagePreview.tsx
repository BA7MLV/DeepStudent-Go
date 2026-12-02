import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Modal } from '@heroui/react';
import { MODAL_CONTAINER_CLASS, Sym } from '../ui';
import { prefersReducedMotion } from '../utils/viewTransition';
import { takeImagePreviewSource } from './imagePreviewSource';
import { ms } from './motion';
import './image-preview.css';
import { DialogBody } from '../ui/DialogBody';

type PreviewContent =
  | { kind: 'image'; src: string; onError?: () => void }
  // Only SVG already checked by its rendering pipeline may enter this viewer.
  | { kind: 'svg'; svg: string };

interface ImagePreviewProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  content?: PreviewContent;
  /** Stable across thumbnail → original URL changes; changes reset zoom and scroll. */
  contentKey?: string;
  status?: ReactNode;
  footer?: ReactNode;
  onDownload?: () => void;
  downloadLabel?: string;
  navigation?: { index: number; total: number; onChange: (index: number) => void };
  testId?: string;
  testIdPrefix?: string;
}

// Vidstack listens on document. Stop bubbling from the whole dialog, not just
// the canvas, without swallowing Escape, Tab or a button's own keyboard action.
const PLAYER_KEY_RE = /^(?: |Spacebar|k|j|l|m|f|c|i|arrowleft|arrowright|arrowup|arrowdown|home|end|\d)$/i;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;

/** One modal, sizing model and set of controls for raster images and inline SVG. */
export default function ImagePreview(props: ImagePreviewProps) {
  const { isOpen, onOpenChange, contentKey } = props;
  const onExit = useCallback((backdrop: HTMLElement) => {
    if (prefersReducedMotion()) return;
    return new Promise<void>(resolve => {
      requestAnimationFrame(() => {
        if (backdrop.dataset.exiting !== 'true') { resolve(); return; }
        const dialog = backdrop.querySelector('.image-preview');
        void Promise.allSettled((dialog?.getAnimations?.() ?? []).map(animation => animation.finished)).then(() => resolve());
      });
    });
  }, []);
  return <Modal.Root isOpen={isOpen} onOpenChange={onOpenChange}>
    <Modal.Backdrop className="image-preview-backdrop" onExit={onExit}>
      <Modal.Container placement="center" size="lg" className={`${MODAL_CONTAINER_CLASS} image-preview-container`}>
        <PreviewMotion open={isOpen}><PreviewPane key={contentKey} {...props} /></PreviewMotion>
      </Modal.Container>
    </Modal.Backdrop>
  </Modal.Root>;
}

function PreviewMotion({ open, children }: { open: boolean; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const source = useRef<ReturnType<typeof takeImagePreviewSource> | null>(null);
  const previous = useRef<boolean | null>(null);
  const running = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const cancel = () => {
      running.current.forEach(animation => animation.cancel());
      running.current = [];
    };
    const onChange = () => { if (reduced.matches) cancel(); };
    reduced.addEventListener('change', onChange);
    return () => { reduced.removeEventListener('change', onChange); cancel(); previous.current = null; };
  }, []);

  useLayoutEffect(() => {
    const dialog = root.current?.querySelector<HTMLElement>('.image-preview');
    if (!dialog || previous.current === open) return;
    const first = previous.current === null;
    previous.current = open;
    const pending = open ? takeImagePreviewSource() : null;
    if (pending?.rect || pending?.point || !source.current) source.current = pending;

    const current = running.current.length ? getComputedStyle(dialog).transform : 'none';
    const opacity = getComputedStyle(dialog).opacity;
    running.current.forEach(animation => animation.cancel());
    running.current = [];
    if (prefersReducedMotion() || typeof dialog.animate !== 'function') return;

    const thumb = source.current?.element;
    const src = open && first ? source.current?.rect : thumb?.isConnected ? thumb.getBoundingClientRect() : null;
    const dst = dialog.getBoundingClientRect();
    const usable = src && src.width > 0 && src.height > 0 && dst.width > 0 && dst.height > 0 &&
      src.right > 0 && src.left < innerWidth && src.bottom > 0 && src.top < innerHeight;
    const original = source.current;
    const point = original?.point && original.rect && src
      ? { x: src.left + original.point.x - original.rect.left, y: src.top + original.point.y - original.rect.top }
      : original?.point;
    const x = Math.min(dst.width, Math.max(0, point ? point.x - dst.left : dst.width / 2));
    const y = Math.min(dst.height, Math.max(0, point ? point.y - dst.top : dst.height / 2));
    if (first) root.current?.style.setProperty('--preview-origin', `${x}px ${y}px`);
    const tokens = getComputedStyle(document.documentElement);
    const scale = Number(tokens.getPropertyValue('--motion-preview-scale').trim()) || .78;
    const anchor = `scale(${scale})`;
    const fade = open ? ms('--motion-preview-fade', 110) : ms('--motion-preview-out', 150);

    const keyframes = open
      ? [{ transform: first ? anchor : current }, { transform: 'none' }]
      : [{ transform: current }, { transform: usable ? anchor : 'none' }];
    const easing = open
      ? tokens.getPropertyValue('--motion-preview-spring').trim()
      : tokens.getPropertyValue('--ease-in').trim();
    const options = { duration: open ? ms('--motion-preview-in', 540) : ms('--motion-preview-out', 150), fill: open ? 'none' : 'forwards' } as const;
    try {
      running.current.push(dialog.animate(keyframes, { ...options, easing }));
    } catch {
      running.current.push(dialog.animate(keyframes, { ...options, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
    }
    running.current.push(dialog.animate([{ opacity: open && first ? 0 : Number(opacity) }, { opacity: open ? 1 : 0 }], {
      duration: fade, fill: options.fill, easing: open ? 'ease-out' : 'ease-in',
    }));
    if (open && first) for (const chrome of dialog.querySelectorAll<HTMLElement>('.image-preview__header button, .image-preview__footer button')) {
      running.current.push(chrome.animate([{ opacity: 0, scale: '.7' }, { opacity: 1, scale: '1' }], {
        delay: ms('--motion-preview-chrome-delay', 60), duration: ms('--motion-preview-chrome-in', 300),
        fill: 'backwards', easing: tokens.getPropertyValue('--motion-preview-chrome-ease').trim(),
      }));
    }
  }, [open]);

  return <div ref={root} className="image-preview-events">{children}</div>;
}

function PreviewPane({ title, content, status, footer, onOpenChange, onDownload, downloadLabel = '下载图片', navigation, testId = 'image-preview-dialog', testIdPrefix = 'image-preview' }: ImagePreviewProps) {
  const [zoom, setZoom] = useState(1);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [intrinsic, setIntrinsic] = useState({ width: 0, height: 0 });
  const scroll = useRef<HTMLDivElement>(null);
  // 滚轮缩放锚点：光标下的内容坐标，缩放后把同一坐标滚回光标处。
  const wheelAnchor = useRef<{ ax: number; ay: number; cx: number; cy: number } | null>(null);
  const svgRoot = useRef<HTMLDivElement>(null);
  const eventsRoot = useRef<HTMLDivElement>(null);
  const svg = content?.kind === 'svg' ? content.svg : undefined;

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    // Also keeps keyboard navigation inside the viewer when changing images.
    el.focus({ preventScroll: true });
    const measure = () => setViewport({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = svgRoot.current?.querySelector('svg');
    if (!el) return;
    const box = el.viewBox.baseVal;
    setIntrinsic({ width: box.width || el.width.baseVal.value || 800, height: box.height || el.height.baseVal.value || 600 });
  }, [svg]);

  // 100% always means the entire image fits, including very tall PDF pages and
  // very wide diagrams. Both media use the same pixel box at every zoom level.
  const scale = intrinsic.width > 0 && intrinsic.height > 0
    ? Math.min(viewport.width / intrinsic.width, viewport.height / intrinsic.height) * zoom : 0;
  const width = intrinsic.width * scale;
  const height = intrinsic.height * scale;
  const resize = (next: number) => setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next)));
  const reset = () => {
    setZoom(1);
    if (scroll.current) { scroll.current.scrollLeft = 0; scroll.current.scrollTop = 0; }
  };
  const hasGallery = !!navigation && navigation.total > 1;

  // React 的 onWheel 是被动监听，preventDefault 无效，必须用原生监听挡住页面滚动。
  useEffect(() => {
    const el = scroll.current;
    if (!el || !content) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * Math.exp(-event.deltaY * 0.002)));
      if (next === zoom) return;
      const rect = el.getBoundingClientRect();
      const ax = event.clientX - rect.left;
      const ay = event.clientY - rect.top;
      const padX = Math.max(0, (el.clientWidth - width) / 2);
      const padY = Math.max(0, (el.clientHeight - height) / 2);
      wheelAnchor.current = { ax, ay, cx: (el.scrollLeft + ax - padX) / scale, cy: (el.scrollTop + ay - padY) / scale };
      setZoom(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [content, zoom, scale, width, height]);

  // 锚点在渲染出新尺寸后生效：把滚轮前光标下的内容点滚回光标处。
  useLayoutEffect(() => {
    const el = scroll.current;
    const anchor = wheelAnchor.current;
    if (!el || !anchor) return;
    wheelAnchor.current = null;
    const padX = Math.max(0, (el.clientWidth - width) / 2);
    const padY = Math.max(0, (el.clientHeight - height) / 2);
    el.scrollLeft = anchor.cx * scale + padX - anchor.ax;
    el.scrollTop = anchor.cy * scale + padY - anchor.ay;
  }, [zoom, scale, width, height]);

  return <div ref={eventsRoot} className="image-preview-events"
    onKeyDown={(event) => {
      if (PLAYER_KEY_RE.test(event.key)) event.stopPropagation();
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (hasGallery && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        const next = navigation.index + (event.key === 'ArrowLeft' ? -1 : 1);
        if (next >= 0 && next < navigation.total) navigation.onChange(next);
      }
      if (event.target !== scroll.current || !content) return;
      if (event.key === '+' || event.key === '=' || event.key === '-') {
        event.preventDefault(); resize(zoom + (event.key === '-' ? -0.5 : 0.5));
      } else if (event.key === '0') { event.preventDefault(); reset(); }
    }}
    onKeyUp={(event) => { if (PLAYER_KEY_RE.test(event.key)) event.stopPropagation(); }}>
    <Modal.Dialog className="image-preview" data-testid={testId} data-zoom={zoom}>
      <Modal.Header className="image-preview__header">
        <Modal.Heading className="image-preview__title" title={title}>{title}</Modal.Heading>
        {hasGallery && <span className="image-preview__count" aria-live="polite">{navigation.index + 1} / {navigation.total}</span>}
        <Button isIconOnly variant="tertiary" aria-label="关闭图片预览" onPress={() => onOpenChange(false)}><Sym name="close" /></Button>
      </Modal.Header>
      <DialogBody className="image-preview__body">
        <div ref={scroll} className="image-preview__scroll" tabIndex={0} role="region" aria-label="图片，可缩放并滚动查看">
          {content ? <div className="image-preview__stage" style={{ width, height }}>
            <div className="image-preview__content" style={{ width, height, visibility: scale > 0 ? undefined : 'hidden' }}
              onDoubleClick={() => zoom === 1 ? resize(2) : reset()}>
              {content.kind === 'image' ? <img src={content.src} alt={title} decoding="async" referrerPolicy="no-referrer"
                onLoad={(event) => setIntrinsic({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
                onError={content.onError} />
                : <div ref={svgRoot} className="image-preview__svg" role="img" aria-label={title} dangerouslySetInnerHTML={{ __html: content.svg }} />}
            </div>
          </div> : <div className="image-preview__status">{status}</div>}
        </div>
      </DialogBody>
      <Modal.Footer className="image-preview__footer">
        {footer && <div className="image-preview__origin">{footer}</div>}
        <div className="image-preview__tools">
          {hasGallery && <Button isIconOnly variant="tertiary" aria-label="上一张图片" isDisabled={navigation.index === 0} onPress={() => navigation.onChange(navigation.index - 1)}><Sym name="chevron_left" /></Button>}
          <Button isIconOnly variant="tertiary" aria-label="缩小图片" data-testid={`${testIdPrefix}-zoom-out`} isDisabled={!content || zoom <= MIN_ZOOM} onPress={() => resize(zoom - 0.5)}><Sym name="zoom_out" /></Button>
          <Button variant="tertiary" aria-label="适应窗口" data-testid={`${testIdPrefix}-zoom-reset`} isDisabled={!content} onPress={reset}>
            <span className="image-preview__zoom" data-testid={`${testIdPrefix}-zoom-label`}>{Math.round(zoom * 100)}%</span>
          </Button>
          <Button isIconOnly variant="tertiary" aria-label="放大图片" data-testid={`${testIdPrefix}-zoom-in`} isDisabled={!content || zoom >= MAX_ZOOM} onPress={() => resize(zoom + 0.5)}><Sym name="zoom_in" /></Button>
          {onDownload && <Button isIconOnly variant="tertiary" aria-label={downloadLabel} data-testid={`${testIdPrefix}-zoom-download`} onPress={onDownload}><Sym name="download" /></Button>}
          {hasGallery && <Button isIconOnly variant="tertiary" aria-label="下一张图片" isDisabled={navigation.index === navigation.total - 1} onPress={() => navigation.onChange(navigation.index + 1)}><Sym name="chevron_right" /></Button>}
        </div>
      </Modal.Footer>
    </Modal.Dialog>
  </div>;
}
