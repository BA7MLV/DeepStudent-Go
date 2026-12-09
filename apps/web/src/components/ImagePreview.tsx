import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Modal } from '@heroui/react';
import { MODAL_CONTAINER_CLASS, Sym } from '../ui';
import { prefersReducedMotion } from '../utils/viewTransition';
import { createPreviewFlight, fittedPreviewGeometry, measurePreviewMedia, measurePreviewReturn, type ImagePreviewSource, type PreviewGeometry } from './imagePreviewSource';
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
  motionSource?: ImagePreviewSource | null;
  motionKey?: string;
  onAfterClose?: () => void;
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
  const { isOpen, onOpenChange, contentKey, motionSource, motionKey = contentKey ?? '', onAfterClose } = props;
  const exit = useRef<Promise<void> | null>(null);
  const afterClose = useRef(onAfterClose);
  useLayoutEffect(() => { afterClose.current = onAfterClose; }, [onAfterClose]);
  const onExit = useCallback((backdrop: HTMLElement) => {
    return new Promise<void>(resolve => {
      requestAnimationFrame(() => {
        const transition = exit.current;
        const finish = () => {
          if (transition === exit.current && backdrop.dataset.exiting === 'true' && backdrop.isConnected) afterClose.current?.();
          resolve();
        };
        if (backdrop.dataset.exiting !== 'true') { resolve(); return; }
        void Promise.allSettled([transition, ...(backdrop.getAnimations?.() ?? []).map(animation => animation.finished)]).then(finish);
      });
    });
  }, []);
  return <Modal.Root isOpen={isOpen} onOpenChange={onOpenChange}>
    <Modal.Backdrop className="image-preview-backdrop" onExit={onExit}>
      <Modal.Container placement="center" size="lg" className={`${MODAL_CONTAINER_CLASS} image-preview-container`}>
        <PreviewMotion open={isOpen} onClose={() => onOpenChange(false)} source={motionSource ?? null} mediaKey={motionKey} exit={exit}>
          <PreviewPane key={contentKey} {...props} />
        </PreviewMotion>
      </Modal.Container>
    </Modal.Backdrop>
  </Modal.Root>;
}

const PREVIEW_MEDIA = '.image-preview__content > img, .image-preview__svg > svg';
const phonePreview = '(max-width: 640px), (orientation: landscape) and (max-height: 520px) and (max-width: 1100px)';
type Flight = ReturnType<typeof createPreviewFlight>;
type Drag = { id: number; x: number; y: number; lastY: number; lastTime: number; velocity: number; base?: PreviewGeometry };

function viewerMedia(dialog: HTMLElement) {
  const media = dialog.querySelector<HTMLImageElement | SVGSVGElement>(PREVIEW_MEDIA);
  const geometry = media && (!(media instanceof HTMLImageElement) || media.naturalWidth) ? measurePreviewMedia(media) : null;
  return media && geometry ? { media, geometry } : null;
}

function PreviewMotion({ open, onClose, source, mediaKey, exit, children }: {
  open: boolean; onClose: () => void; source: ImagePreviewSource | null; mediaKey: string;
  exit: React.RefObject<Promise<void> | null>; children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef<{ open: boolean; key: string } | null>(null);
  const flight = useRef<Flight | null>(null);
  const hidden = useRef<Element[]>([]);
  const running = useRef<Animation[]>([]);
  const drag = useRef<Drag | null>(null);
  const releaseDuration = useRef<number | null>(null);
  const keyboardClose = useRef(false);

  const cancel = () => { running.current.forEach(animation => animation.cancel()); running.current = []; };
  const reveal = () => {
    hidden.current.forEach(el => el.removeAttribute('data-preview-in-flight'));
    hidden.current = [];
    root.current?.removeAttribute('data-preview-flight');
    flight.current?.remove();
    flight.current = null;
  };
  const hide = (el: Element) => { el.setAttribute('data-preview-in-flight', ''); hidden.current.push(el); };
  const track = (animations: Animation[], done?: () => void) => {
    running.current = animations;
    return Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (running.current === animations) done?.();
    });
  };

  useLayoutEffect(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const reset = () => { drag.current = null; cancel(); reveal(); };
    reduced.addEventListener('change', reset);
    window.addEventListener('resize', reset);
    window.visualViewport?.addEventListener('resize', reset);
    return () => {
      reduced.removeEventListener('change', reset);
      window.removeEventListener('resize', reset);
      window.visualViewport?.removeEventListener('resize', reset);
      reset(); previous.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const container = root.current;
    const dialog = container?.querySelector<HTMLElement>('.image-preview');
    const viewport = dialog?.querySelector<HTMLElement>('.image-preview__scroll');
    if (!container || !dialog || !viewport || typeof dialog.animate !== 'function') return;
    const last = previous.current;
    previous.current = { open, key: mediaKey };
    if (last?.open === open) {
      if (last.key !== mediaKey) { drag.current = null; cancel(); reveal(); }
      return;
    }
    // Capture the painted frames *before* cancelling, including a live drag.
    const painted = last?.key === mediaKey ? flight.current?.read() : undefined;
    const paintedOpacity = flight.current ? getComputedStyle(flight.current.layer).opacity : '1';
    const opacity = last ? Number(getComputedStyle(dialog).opacity) : 0;
    const released = releaseDuration.current;
    releaseDuration.current = null;
    const keyboard = open ? source?.keyboard : keyboardClose.current || source?.keyboard;
    keyboardClose.current = false;
    drag.current = null;
    cancel();
    if (!painted) reveal();
    const reduced = prefersReducedMotion();
    const thumb = source?.key === mediaKey && source.media.isConnected ? source : null;
    const target = viewerMedia(dialog);
    const landing = target?.geometry ?? (thumb && fittedPreviewGeometry(viewport, thumb.initial.box));
    const origin = open ? (last ? measurePreviewReturn(thumb, mediaKey) : thumb?.initial) : measurePreviewReturn(thumb, mediaKey);
    const easing = getComputedStyle(document.documentElement).getPropertyValue('--ease-smooth-out').trim() || 'ease-out';
    const phoneTime = ms('--motion-preview-in', 540);
    const normalTime = Math.round(phoneTime * (matchMedia(phonePreview).matches ? 1 : 2 / 3) * (keyboard ? .75 : 1));
    const duration = released ?? normalTime;
    let animations: Animation[] = [];
    const sharedMedia = open ? thumb?.media : target?.media;
    if (!reduced && origin && landing && thumb && (sharedMedia || flight.current)) {
      const current = flight.current ?? (sharedMedia && createPreviewFlight(sharedMedia, dialog, landing));
      if (!current) return;
      flight.current = current;
      container.setAttribute('data-preview-flight', '');
      hide(thumb.media);
      const from = painted ?? current.frame(open ? origin : landing);
      animations = current.animate(from, current.frame(open ? landing : origin), duration, easing);
      const done = () => {
        if (!open) return;
        cancel();
        if (viewerMedia(dialog)) { reveal(); return; }
        // If the original is still loading, let the landed thumbnail give way to
        // the real status (or to the original if it finishes during the fade).
        container.removeAttribute('data-preview-flight');
        track([current.layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms('--duration-quick', 150), fill: 'forwards' })], () => { cancel(); reveal(); });
      };
      // Let the real dialog take its final layout immediately; only its nonshared
      // surface and chrome fade. The flight is outside that opacity stack.
      animations.push(dialog.animate([{ opacity, offset: 0 }, { opacity, offset: open ? .48 : 0 }, { opacity: open ? 1 : 0, offset: open ? 1 : .32 }, { opacity: open ? 1 : 0, offset: 1 }],
        { duration, fill: 'both', easing: 'linear' }));
      exit.current = track(animations, done);
      return;
    }
    const fade = ms('--duration-quick', 150);
    if (painted && flight.current) {
      if (open) container.removeAttribute('data-preview-flight');
      flight.current.paint(painted);
      animations.push(flight.current.layer.animate([{ opacity: paintedOpacity }, { opacity: 0 }], { duration: fade, fill: 'forwards' }));
    }
    animations.push(dialog.animate([{ opacity }, { opacity: open ? 1 : 0 }], { duration: fade, fill: 'both', easing: 'ease-in-out' }));
    exit.current = track(animations, () => { if (open) { cancel(); reveal(); } });
  }, [open, mediaKey, source, exit]);

  const finishDrag = (event: React.PointerEvent, cancelled: boolean) => {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    drag.current = null;
    const current = flight.current;
    if (!gesture.base || !current) return;
    const distance = Math.max(0, event.clientY - gesture.y);
    const speed = event.timeStamp - gesture.lastTime < 85 ? Math.max(0, gesture.velocity) : 0;
    if (!cancelled && distance + speed * 150 > Math.min(165, innerHeight * .23)) {
      releaseDuration.current = Math.max(180, Math.min(420, 410 - distance * .45 - speed * 65));
      onClose();
      return;
    }
    const opacity = root.current?.querySelector('.image-preview');
    const fromOpacity = opacity ? getComputedStyle(opacity).opacity : '1';
    cancel();
    const animations = current.animate(current.read(), current.frame(gesture.base), 240, 'cubic-bezier(.22, 1, .36, 1)');
    if (opacity) animations.push(opacity.animate([{ opacity: fromOpacity }, { opacity: 1 }], { duration: 240, fill: 'both' }));
    track(animations, () => { cancel(); reveal(); });
  };

  return <div ref={root} className="image-preview-events"
    onKeyDownCapture={event => {
      if (event.key === 'Escape') keyboardClose.current = true;
    }}
    onPointerDown={event => {
      if (drag.current && drag.current.id !== event.pointerId) {
        drag.current = null; cancel(); reveal(); return;
      }
      const viewport = (event.target as Element).closest('.image-preview__scroll');
      if (!open || !event.isPrimary || !viewport || event.pointerType !== 'touch' || !matchMedia(phonePreview).matches || prefersReducedMotion() ||
          !viewport.closest('[data-zoom="1"]') || viewport.scrollTop || viewport.scrollLeft ||
          viewport.scrollHeight > viewport.clientHeight + 1 || viewport.scrollWidth > viewport.clientWidth + 1 || flight.current) return;
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, lastY: event.clientY, lastTime: event.timeStamp, velocity: 0 };
    }}
    onPointerMove={event => {
      const gesture = drag.current;
      if (!gesture || gesture.id !== event.pointerId) return;
      const y = event.clientY - gesture.y;
      const x = event.clientX - gesture.x;
      const dialog = root.current?.querySelector<HTMLElement>('.image-preview');
      if (!dialog) return;
      if (!gesture.base) {
        if (y < -8 || Math.abs(x) > Math.max(8, y)) { drag.current = null; return; }
        if (y < 8) return;
        const target = viewerMedia(dialog);
        if (!target) { drag.current = null; return; }
        // Real touch pointers already have implicit capture. Keep that target
        // rather than moving capture and firing a spurious lost-capture event.
        gesture.base = target.geometry;
        flight.current = createPreviewFlight(target.media, dialog, target.geometry);
        root.current?.setAttribute('data-preview-flight', '');
      }
      const current = flight.current;
      if (!current) return;
      const delta = Math.max(0, y), progress = Math.min(1, delta / 260), scale = 1 - .18 * progress;
      const box = gesture.base.box;
      current.paint(current.frame({ ...gesture.base, box: { x: box.x + x + box.width * (1 - scale) / 2,
        y: box.y + delta + box.height * (1 - scale) / 2, width: box.width * scale, height: box.height * scale } }));
      cancel();
      running.current = [dialog.animate([{ opacity: 1 - .65 * progress }], { duration: 0, fill: 'forwards' })];
      if (event.timeStamp > gesture.lastTime) gesture.velocity = (event.clientY - gesture.lastY) / (event.timeStamp - gesture.lastTime);
      gesture.lastY = event.clientY; gesture.lastTime = event.timeStamp;
    }}
    onPointerUp={event => finishDrag(event, false)} onPointerCancel={event => finishDrag(event, true)}
    onLostPointerCapture={event => finishDrag(event, true)}>{children}</div>;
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
