type Media = HTMLImageElement | SVGSVGElement;
type Box = { x: number; y: number; width: number; height: number };
type Geometry = { box: Box; clip: string; fold: string };
const FULL = 'polygon(0% 0%, 100% 0%, 100% 0%, 100% 100%, 0% 100%)';

export interface ImagePreviewSource {
  media: Media;
  key: string;
  url?: string;
  initial: Geometry;
  keyboard: boolean;
}

const bounds = (r: DOMRect): Box => ({ x: r.left, y: r.top, width: r.width, height: r.height });

export function captureImagePreviewSource(element: Element | null, key: string, keyboard = false): ImagePreviewSource | null {
  // SVG callers pass the actual diagram, not a button that may contain an icon.
  const media = element instanceof SVGSVGElement ? element : element?.querySelector<HTMLImageElement>('img');
  if (!media) return null;
  if (media instanceof HTMLImageElement && (!media.complete || !media.naturalWidth)) return null;
  const initial = measurePreviewMedia(media);
  return initial ? { media, key, initial, keyboard, url: media instanceof HTMLImageElement ? media.currentSrc : undefined } : null;
}

export function captureImagePreviewPress(event: { target: Element; pointerType: string }, key: string) {
  return captureImagePreviewSource(event.target, key, /^(keyboard|virtual)$/.test(event.pointerType));
}

export function measurePreviewMedia(media: Media, returning = false): Geometry | null {
  const css = getComputedStyle(media);
  if (!media.isConnected || css.visibility === 'hidden') return null;
  // The existing modal backdrop can recede the work area. On return target its
  // unscaled position, not the transient position underneath the open dialog.
  const shell = returning ? media.closest<HTMLElement>('.app-viewport > :is(.app-navigation-shell, .page, .page-shell)') : null;
  const shellRect = shell?.getBoundingClientRect();
  const scale = shell ? parseFloat(getComputedStyle(shell).scale) || 1 : 1;
  const centerX = shellRect ? shellRect.left + shellRect.width / 2 : 0;
  const centerY = shellRect ? shellRect.top + shellRect.height / 2 : 0;
  const rect = (el: Element): Box => {
    const r = bounds(el.getBoundingClientRect());
    return scale === 1 || !scale ? r : { x: centerX + (r.x - centerX) / scale, y: centerY + (r.y - centerY) / scale, width: r.width / scale, height: r.height / scale };
  };
  const element = rect(media);
  if (!element.width || !element.height) return null;
  let box = element;
  if (media instanceof HTMLImageElement && media.naturalWidth && /^(cover|contain|scale-down)$/.test(css.objectFit)) {
    const ratios = [element.width / media.naturalWidth, element.height / media.naturalHeight];
    const fit = css.objectFit === 'cover' ? Math.max(...ratios) : Math.min(...ratios, css.objectFit === 'scale-down' ? 1 : Infinity);
    const width = media.naturalWidth * fit, height = media.naturalHeight * fit;
    const position = css.objectPosition.split(' ').map(p => p.endsWith('%') ? parseFloat(p) / 100 : .5);
    box = { x: element.x + (element.width - width) * position[0], y: element.y + (element.height - height) * position[1], width, height };
  }
  const vp = window.visualViewport;
  let left = Math.max(vp?.offsetLeft ?? 0, element.x, box.x);
  let top = Math.max(vp?.offsetTop ?? 0, element.y, box.y);
  let right = Math.min((vp?.offsetLeft ?? 0) + (vp?.width ?? innerWidth), element.x + element.width, box.x + box.width);
  let bottom = Math.min((vp?.offsetTop ?? 0) + (vp?.height ?? innerHeight), element.y + element.height, box.y + box.height);
  let radius = css.borderTopLeftRadius;
  for (let parent = media.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const clipsX = /hidden|clip|auto|scroll/.test(style.overflowX);
    const clipsY = /hidden|clip|auto|scroll/.test(style.overflowY);
    if (!clipsX && !clipsY) continue;
    const r = rect(parent);
    if (clipsX) { left = Math.max(left, r.x); right = Math.min(right, r.x + r.width); }
    if (clipsY) { top = Math.max(top, r.y); bottom = Math.min(bottom, r.y + r.height); }
    if (clipsX && clipsY && parent.matches('button')) radius = style.borderTopLeftRadius;
  }
  if (right - left < 1 || bottom - top < 1) return null;
  const pct = (amount: number, size: number) => `${Math.max(0, amount / size) * 100}%`;
  const corner = parseFloat(radius) || 0;
  const clip = `inset(${pct(top - box.y, box.height)} ${pct(box.x + box.width - right, box.width)} ${pct(box.y + box.height - bottom, box.height)} ${pct(left - box.x, box.width)} round ${pct(corner, box.width)} / ${pct(corner, box.height)})`;
  // The Finder paper thumbnail has a folded corner over the image.
  const cut = css.clipPath.startsWith('polygon(') ? Math.max(0, (parseFloat(css.getPropertyValue('--finder-fold')) || 0) - 1) : 0;
  // Map the fold from the img element to the painted content. With contain,
  // the fold may extend outside the pixels; the outer inset handles that crop.
  const point = (x: number, y: number) => `${(element.x + x - box.x) / box.width * 100}% ${(element.y + y - box.y) / box.height * 100}%`;
  const fold = cut ? `polygon(${point(0, 0)}, ${point(element.width - cut, 0)}, ${point(element.width, cut)}, ${point(element.width, element.height)}, ${point(0, element.height)})` : FULL;
  return { box, clip, fold };
}

export function measurePreviewReturn(source: ImagePreviewSource | null, key: string) {
  if (!source || source.key !== key || (source.media instanceof HTMLImageElement && (source.media.currentSrc !== source.url || !source.media.naturalWidth))) return null;
  return measurePreviewMedia(source.media, true);
}

export function fittedPreviewGeometry(viewport: HTMLElement, { width, height }: Box): Geometry | null {
  const r = viewport.getBoundingClientRect();
  const ratio = Math.min(r.width / width, r.height / height);
  if (!ratio) return null;
  return { box: { x: r.x + (r.width - width * ratio) / 2, y: r.y + (r.height - height * ratio) / 2, width: width * ratio, height: height * ratio },
    clip: 'inset(0% 0% 0% 0% round 0%)', fold: FULL };
}

export type PreviewGeometry = Geometry;

/** A paint-only copy lives above the fading backdrop. The real nodes still own
 * layout, focus and events. Only one copy of the media is painted in flight. */
export function createPreviewFlight(media: Media, dialog: HTMLElement, base: Geometry) {
  const layer = document.createElement('div');
  const copy = media.cloneNode(true) as Media;
  const css = getComputedStyle(media);
  if (copy instanceof HTMLImageElement && media instanceof HTMLImageElement) {
    copy.removeAttribute('srcset');
    copy.src = media.currentSrc;
    copy.loading = 'eager';
  }
  copy.style.font = css.font;
  copy.style.color = css.color;
  layer.className = 'image-preview-flight';
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;
  const backdrop = dialog.closest<HTMLElement>('.image-preview-backdrop');
  const z = backdrop ? Number(getComputedStyle(backdrop).zIndex) : 0;
  Object.assign(layer.style, { width: `${base.box.width}px`, height: `${base.box.height}px`, zIndex: Number.isFinite(z) ? String(z + 1) : '' });
  if (copy instanceof SVGSVGElement && typeof layer.attachShadow === 'function') {
    // Mermaid's generated styles and fragment identifiers are local to the
    // diagram. Keep those references together without adding duplicate IDs.
    copy.style.setProperty('width', '100%', 'important');
    copy.style.setProperty('height', '100%', 'important');
    copy.style.setProperty('max-width', 'none', 'important');
    copy.style.setProperty('max-height', 'none', 'important');
    copy.style.display = 'block';
    layer.attachShadow({ mode: 'open' }).append(copy);
  } else layer.append(copy);
  document.body.append(layer);
  const frame = ({ box, clip, fold }: Geometry) => ({ transform: `translate(${box.x}px, ${box.y}px) scale(${box.width / base.box.width}, ${box.height / base.box.height})`, clipPath: clip, fold });
  const read = () => ({ transform: getComputedStyle(layer).transform, clipPath: getComputedStyle(layer).clipPath, fold: getComputedStyle(copy).clipPath });
  const paint = ({ transform, clipPath, fold }: ReturnType<typeof frame>) => {
    layer.style.transform = transform;
    layer.style.clipPath = clipPath;
    copy.style.clipPath = fold;
  };
  const animate = (from: ReturnType<typeof frame>, to: ReturnType<typeof frame>, duration: number, easing: string) => {
    const { fold: first, ...start } = from;
    const { fold: last, ...end } = to;
    paint(to);
    return [layer.animate([start, end], { duration, easing }), copy.animate([{ clipPath: first }, { clipPath: last }], { duration, easing })];
  };
  return { layer, frame, read, paint, animate, remove: () => layer.remove() };
}
