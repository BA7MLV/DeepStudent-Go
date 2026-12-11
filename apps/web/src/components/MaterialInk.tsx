import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Popover, ToggleButton, ToggleButtonGroup } from '@heroui/react';
import { Sym } from '../ui/icons';
import { db } from '../store/db';
import { cloud } from '../cloud/state';
import { observeLearningCommands, readActiveLearningCommands, saveAnnotations, type LearningCommandRow } from '../client/learning';
import { liveQuery } from 'dexie';
import { loadCollection, observeCollection } from '../client/collections';
import { accountLifecycle, accountLifetime } from '../client/account-lifecycle';
import { captureExitDispatch } from '../client/exit-review';
import { registerPageOriginals } from '../client/page-originals';
import { generationChanged } from '../client/data-generation';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { hitsInk, inkPath, inkOpacity, type InkNib, type InkPoint, type InkStroke, type InkTool } from '../materials/ink';
import { useSelectionAsk } from '../store/selectionAsk';
import { uuid } from '../utils/uuid';
import { InkInput } from '../materials/inkInput';
import { cleanSelectionText, isUsableSelection } from '../materials/region';
import { hitText, indexText, makeTextAnchor, resolveTextAnchor, selectionOffsets, textRects, type TextIndex } from '../materials/textHighlight';
import './material-ink.css';
import { useOverlayRoom } from '../ui/overlaySurface';

interface Change { add: InkStroke[]; remove: InkStroke[] }
interface InkContextValue {
  toolbarActions?: ReactNode;
  defaultTool: 'pan' | 'read';
  materialId: string;
  tool: InkTool;
  setTool: (tool: InkTool) => void;
  color: string;
  highlightColor: string;
  highlightOpacity: number;
  setColor: (color: string) => void;
  width: number;
  setWidth: (width: number) => void;
  nib: InkNib;
  setNib: (nib: InkNib) => void;
  opacity: number;
  setOpacity: (opacity: number) => void;
  smoothing: number;
  setSmoothing: (smoothing: number) => void;
  finger: boolean;
  setFinger: (finger: boolean) => void;
  ready: boolean;
  status: string;
  error: string | null;
  retry: () => void;
  strokes: ReadonlyMap<string, InkStroke[]>;
  commit: (change: Change) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  input: InkInput;
}
const InkContext = createContext<InkContextValue | null>(null);
export const useMaterialInk = () => useContext(InkContext)!;
const EMPTY: InkStroke[] = [];

export function MaterialInkProvider({ materialId, children, toolbarActions, defaultTool = 'pan' }: { materialId: string; children: ReactNode; toolbarActions?: ReactNode; defaultTool?: 'pan' | 'read' }) {
  const { t } = useTranslation('settings', { keyPrefix: 'recovery' });
  const [tool, setTool] = useState<InkTool>(defaultTool);
  const [penColor, setPenColor] = useState('#dc2626');
  const [highlightColor, setHighlightColor] = useState('#facc15');
  const [width, setWidth] = useState(3);
  const [nib, setNib] = useState<InkNib>('pressure');
  const [penOpacity, setPenOpacity] = useState(1);
  const [highlightOpacity, setHighlightOpacity] = useState(0.25);
  const [smoothing, setSmoothing] = useState(0.35);
  const [finger, setFinger] = useState(false);
  const [ready, setReady] = useState(false);
  const [rows, setRows] = useState<InkStroke[]>([]);
  const [databaseScope] = useState(() => db);
  const [status, setStatus] = useState('正在读取批注…');
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<{ past: Change[]; future: Change[] }>({ past: [], future: [] });
  const queue = useRef<(Change & { operationId: string; allowed: () => boolean })[]>([]);
  const sources = useRef<{ saved?: InkStroke[]; pending?: LearningCommandRow[] }>({});
  const saving = useRef(false);
  const mounted = useRef(false);
  const [input] = useState(() => new InkInput());
  const inputRoot = useRef<HTMLDivElement>(null);
  const writing = ready && tool !== 'read' && tool !== 'pan';
  const panGesture = useRef<{ id: number; root: HTMLElement; x: number; y: number; left: number; top: number } | null>(null);
  const endPan = useCallback(() => {
    const gesture = panGesture.current;
    panGesture.current = null;
    if (!gesture) return;
    delete gesture.root.dataset.dragging;
    if (gesture.root.hasPointerCapture(gesture.id)) gesture.root.releasePointerCapture(gesture.id);
  }, []);
  useEffect(() => endPan, [tool, endPan]);
  const highlighting = tool === 'highlight' || tool === 'text-highlight';
  const fingerInput = useRef(false);
  fingerInput.current = highlighting || (tool !== 'smart' && finger);
  useEffect(() => {
    if (writing && inputRoot.current) return input.attach(inputRoot.current, () => fingerInput.current);
  }, [input, writing]);

  const publish = useCallback(() => {
      const { saved, pending } = sources.current;
      if (!mounted.current || databaseScope !== db || !saved || !pending) return;
      const projection = new Map(saved.map(row => [row.id, row]));
      for (const command of pending) for (const edit of command.request.edits) {
        if (edit.kind !== 'materialAnnotation') continue;
        if (edit.expected) projection.delete(edit.expected.id);
        if (edit.value) projection.set(edit.value.id, edit.value);
      }
      for (const change of queue.current) {
        for (const row of change.remove) projection.delete(row.id);
        for (const row of change.add) projection.set(row.id, row);
      }
      setRows([...projection.values()]);
      setReady(true);
      setError(null);
      setStatus(pending.some(row => row.state === 'conflict') ? t('inkConflict') : pending.length ? t('inkPending') : t('inkConfirmed'));
  }, [databaseScope, t]);
  const [attempt, retryRead] = useState(0);

  useEffect(() => {
    mounted.current = true;
    sources.current = {};
    setReady(false);
    let active = true, fromWatch = false;
    const lifetime = cloud.enabled ? accountLifetime(cloud.userId) : undefined;
    const current = () => active && databaseScope === db && (!lifetime || lifetime.current());
    const error = () => { if (current()) { setError(i18n.t('dataDelivery.inkLoadFailed')); } };
    const saved = (rows: InkStroke[]) => { if (current()) { sources.current.saved = rows; publish(); } };
    const pending = () => { if (current()) {
      sources.current.pending = (lifetime ? readActiveLearningCommands(lifetime) : [])
        .filter(row => row.error !== generationChanged && row.entities.includes(`ink:${materialId}`));
      publish();
    } };
    const unsubscribe = lifetime ? observeLearningCommands(lifetime, pending) : undefined;
    const forgetOriginals = lifetime && registerPageOriginals(lifetime, () => {
      const registered = new Set(readActiveLearningCommands(lifetime).map(row => row.operationId));
      return queue.current.filter(change => !registered.has(change.operationId)).map(({ operationId, add, remove }) => ({
        kind: 'learningQueued', key: operationId, input: { materialId, add, remove },
      }));
    });
    if (!lifetime) pending();
    const local = !lifetime ? liveQuery(() => databaseScope.materialInk.where('materialId').equals(materialId).sortBy('createdAt')).subscribe({ next: saved, error }) : undefined;
    const remote = lifetime ? observeCollection<InkStroke>('materialInk', materialId, {
      next: rows => { fromWatch = true; saved(rows); }, error,
    }) : undefined;
    // On a reconnect the watch may lag; an explicit retry also checks the
    // current collection, but never overwrites a newer watch result.
    if (lifetime && attempt > 0) void loadCollection<InkStroke>('materialInk', materialId).then(rows => { if (!fromWatch) saved(rows); }, error);
    const cleanup = () => { active = false; mounted.current = false; remote?.unsubscribe(); local?.unsubscribe(); unsubscribe?.(); };
    const unown = lifetime?.own(() => { cleanup(); sources.current = {}; queue.current = []; setReady(false); setRows([]); });
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (queue.current.length) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => { forgetOriginals?.(); unown?.(); cleanup(); window.removeEventListener('beforeunload', beforeUnload); };
  }, [attempt, databaseScope, materialId, publish]);

  // 按画/撤销/重做的原顺序把每笔输入转交给当前账号页面。
  const flush = useCallback(async () => {
    if (saving.current) return;
    saving.current = true;
    if (mounted.current) { setError(null); setStatus('正在保存批注…'); }
    try {
      while (queue.current.length) {
        if (databaseScope !== db) throw new Error('client_account_changed');
        const change = queue.current[0];
        await saveAnnotations(materialId, change.remove, change.add, change.operationId, change.allowed);
        queue.current.shift();
      }
      if (mounted.current && databaseScope === db) publish();
    } catch {
      if (mounted.current) setError('批注尚未保存，请重试。');
    } finally { saving.current = false; }
  }, [materialId, databaseScope, publish]);

  const apply = useCallback((change: Change) => {
    const lifetime = accountLifecycle.current();
    if (!lifetime || databaseScope !== db) return;
    const allowed = captureExitDispatch(lifetime);
    const deleted = new Set(change.remove.map((s) => s.id));
    setRows((previous) => [...previous.filter((s) => !deleted.has(s.id)), ...change.add]);
    queue.current.push({ ...change, operationId: crypto.randomUUID(), allowed });
    void flush();
  }, [databaseScope, flush]);
  const commit = useCallback((change: Change) => {
    if (!change.add.length && !change.remove.length) return;
    apply(change);
    setHistory((h) => ({ past: [...h.past, change], future: [] }));
  }, [apply]);
  const undo = () => {
    const change = history.past.at(-1);
    if (!change) return;
    apply({ add: change.remove, remove: change.add });
    setHistory({ past: history.past.slice(0, -1), future: [...history.future, change] });
  };
  const redo = () => {
    const change = history.future.at(-1);
    if (!change) return;
    apply(change);
    setHistory({ past: [...history.past, change], future: history.future.slice(0, -1) });
  };
  const strokes = useMemo(() => {
    const bySurface = new Map<string, InkStroke[]>();
    for (const stroke of [...rows].sort((a, b) => a.createdAt - b.createdAt)) {
      const list = bySurface.get(stroke.surface) ?? [];
      list.push(stroke);
      bySurface.set(stroke.surface, list);
    }
    return bySurface;
  }, [rows]);
  return <InkContext value={{ materialId, toolbarActions, defaultTool, tool, setTool, highlightColor, highlightOpacity, color: highlighting ? highlightColor : penColor,
    setColor: highlighting ? setHighlightColor : setPenColor, width, setWidth, finger, setFinger,
    nib, setNib, opacity: highlighting ? highlightOpacity : penOpacity,
    setOpacity: highlighting ? setHighlightOpacity : setPenOpacity, smoothing, setSmoothing,
    ready, status, error, retry: () => { if (ready && queue.current.length) void flush(); else retryRead(n => n + 1); }, strokes, commit, undo, redo,
    canUndo: history.past.length > 0, canRedo: history.future.length > 0, input }}>
    <div ref={inputRoot} className="ink-input-root" data-writing={writing || undefined} data-panning={tool === 'pan' || undefined}
      onPointerDownCapture={(event) => {
        if (tool !== 'pan' || event.button !== 0 || event.pointerType === 'touch' || panGesture.current) return;
        const target = event.target instanceof Element ? event.target : null;
        const root = target?.closest<HTMLElement>('.mr-scroll');
        if (!root || target?.closest('a,button,input,textarea,select,[contenteditable="true"],.md-embedded-ui')) return;
        event.preventDefault();
        window.getSelection()?.removeAllRanges();
        useSelectionAsk.getState().hideBar();
        panGesture.current = { id: event.pointerId, root, x: event.clientX, y: event.clientY, left: root.scrollLeft, top: root.scrollTop };
        root.dataset.dragging = 'true';
        root.setPointerCapture(event.pointerId);
      }}
      onPointerMoveCapture={(event) => {
        const gesture = panGesture.current;
        if (!gesture || gesture.id !== event.pointerId) return;
        gesture.root.scrollLeft = gesture.left - (event.clientX - gesture.x);
        gesture.root.scrollTop = gesture.top - (event.clientY - gesture.y);
      }}
      onPointerUpCapture={(event) => { if (panGesture.current?.id === event.pointerId) endPan(); }}
      onPointerCancelCapture={(event) => { if (panGesture.current?.id === event.pointerId) endPan(); }}
      onLostPointerCapture={(event) => { if (panGesture.current?.id === event.pointerId) endPan(); }}
      onPointerUp={(event) => {
        if (tool === 'pan' || event.button !== 0 || event.pointerType === 'pen') return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.closest('[data-askable],.ink-layer')) return;
        // 抬手后的下一帧再读取，确保浏览器已经提交最后一个选中字形。
        requestAnimationFrame(() => {
        const selection = window.getSelection();
        if (!ready || !selection?.rangeCount || selection.isCollapsed) return;
        const range = selection.getRangeAt(0);
        const root = inputRoot.current;
        if (!root?.contains(range.startContainer) || !root.contains(range.endContainer)) return;
        const text = cleanSelectionText(selection.toString());
        if (!isUsableSelection(text)) return;
        const add: InkStroke[] = [];
        for (const layer of root.querySelectorAll<HTMLElement>('[data-ink-surface]')) {
          const host = layer.parentElement!;
          if (!range.intersectsNode(host)) continue;
          const index = indexText(host), offsets = selectionOffsets(index, range);
          if (!offsets) continue;
          const bounds = host.getBoundingClientRect();
          if (!bounds.width) continue;
          const surface = layer.dataset.inkSurface!;
          add.push({ id: uuid(), materialId, surface, tool: 'highlight', color: highlightColor,
            width: 1, height: bounds.height / bounds.width * 1000, points: [], createdAt: Date.now(),
            renderer: 'freehand-v1', opacity: highlightOpacity, input: 'mouse',
            anchor: makeTextAnchor(index, offsets.start, offsets.end, host, surface),
            rects: textRects(index, offsets.start, offsets.end, host) });
        }
        const first = add[0]?.anchor;
        if (!first) return;
        const bounds = range.getBoundingClientRect();
        useSelectionAsk.getState().showBar({ text, source: first.source, unit: first.unit, unitLabel: first.unitLabel },
          { x: Math.max(8, Math.min(bounds.right, window.innerWidth - 176)), y: bounds.bottom + 6 }, { mark: () => commit({ add, remove: [] }) });
        });
      }}>{children}</div>
  </InkContext>;
}

export function InkToolbar({ disabled = false, onActivate, actions }: { disabled?: boolean; onActivate?: () => void; actions?: ReactNode }) {
  const ink = useMaterialInk();
  /** 墨迹工具条的更多菜单：让开固定条，页面一滚就收起 */
  const room = useOverlayRoom();
  const [expanded, setExpanded] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const toolsId = useId();
  const [showHighlights, setShowHighlights] = useState(false);
  const highlights = [...ink.strokes.values()].flat().filter((s) => s.anchor);
  const select = (tool: InkTool) => {
    onActivate?.();
    if (tool !== 'read') {
      window.getSelection()?.removeAllRanges();
      useSelectionAsk.getState().hideBar();
    }
    ink.setTool(tool);
  };
  return (
    <div className="ink-toolbar" data-testid="ink-toolbar">
      <div className="ink-toolbar__header">
        <Button variant="tertiary" data-testid="ink-toggle" aria-expanded={expanded} aria-controls={toolsId}
          onPress={() => {
            setExpanded(!expanded);
            if (expanded) {
              setShowHighlights(false);
              select(ink.defaultTool);
            }
          }}>
          <Sym name="edit" size={18} /><span>批注工具</span><Sym name={expanded ? 'chevron_up' : 'keyboard_arrow_down'} size={16} />
        </Button>
        {actions}
        <div className="ink-toolbar__spacer" />
        {ink.toolbarActions}
        <Popover isOpen={moreOpen} onOpenChange={setMoreOpen}>
          <Button isIconOnly variant="tertiary" aria-label="更多批注选项" data-testid="ink-more"><Sym name="more_horiz" size={18} /></Button>
          <Popover.Content placement="bottom end" className="ink-options" {...room}>
            <Popover.Dialog aria-label="更多批注选项" className="ink-options__content">
              <ToggleButton isSelected={ink.tool === 'smart'} isDisabled={disabled || !ink.ready} onChange={(selected) => {
                select(selected ? 'smart' : ink.defaultTool);
                if (selected) setExpanded(true);
              }} data-testid="ink-smart">智能批注：笔写字，手指滚动</ToggleButton>
              {!['pan', 'read', 'erase'].includes(ink.tool) && !disabled && <>
                {(ink.tool === 'pen' || ink.tool === 'smart') && <label className="ink-width">笔型 <select aria-label="笔型" value={ink.nib} onChange={(e) => ink.setNib(e.target.value as InkNib)}>
                  <option value="pressure">压感笔</option><option value="ballpoint">圆珠笔</option><option value="brush">毛笔</option>
                </select></label>}
                <label className="ink-color" title="笔迹颜色"><span className="sr-only">笔迹颜色</span><input type="color" value={ink.color} onChange={(e) => ink.setColor(e.target.value)} /></label>
                {ink.tool !== 'text-highlight' && <label className="ink-range">粗细 <input aria-label="笔迹粗细" type="range" min="1" max="12" step="0.5" value={ink.width} onChange={(e) => ink.setWidth(Number(e.target.value))} /><span>{ink.width * (ink.tool === 'highlight' ? 6 : 1)}px</span></label>}
                <label className="ink-range">浓度 <input aria-label="笔迹浓度" type="range" min="5" max="100" step="5" value={Math.round(ink.opacity * 100)} onChange={(e) => ink.setOpacity(Number(e.target.value) / 100)} /><span>{Math.round(ink.opacity * 100)}%</span></label>
                {(ink.tool === 'smart' || ink.tool === 'pen') && <label className="ink-width">美化 <select aria-label="实时字迹美化" value={ink.smoothing} onChange={(e) => ink.setSmoothing(Number(e.target.value))}>
                  <option value={0}>关闭</option><option value={0.35}>轻度平滑</option><option value={0.65}>增强平滑</option>
                </select></label>}
              </>}
              {(ink.tool === 'pen' || ink.tool === 'erase') && !disabled &&
                <ToggleButton isSelected={ink.finger} onChange={ink.setFinger} data-testid="ink-finger">启用手指绘制</ToggleButton>}
              <Button variant="tertiary" data-testid="ink-excerpts" aria-expanded={showHighlights} onPress={() => { setShowHighlights(!showHighlights); setMoreOpen(false); }}>高亮摘录（{highlights.length}）</Button>
            </Popover.Dialog>
          </Popover.Content>
        </Popover>
      </div>
      <div id={toolsId} hidden={!expanded}>
      <div className="ink-toolbar__tools">
        <ToggleButtonGroup aria-label="阅读与批注工具" selectionMode="single" selectedKeys={[ink.tool]}
          isDisabled={disabled || !ink.ready} onSelectionChange={(keys) => {
            const key = [...keys][0] as InkTool | undefined;
            if (key) select(key);
          }}>
          <ToggleButton id="pan" aria-label="拖动阅读" data-testid="ink-pan"><Sym name="pan_tool" size={18} /><span>拖动</span></ToggleButton>
          <ToggleButton id="read" aria-label="选字模式" data-testid="ink-read"><Sym name="text_cursor" size={18} /><span>选字</span></ToggleButton>
          <ToggleButton id="pen" aria-label="画笔" data-testid="ink-pen"><Sym name="edit" size={18} /><span>画笔</span></ToggleButton>
          <ToggleButton id="text-highlight" aria-label={`文字荧光笔：拖过文字，一次后返回${ink.defaultTool === 'read' ? '选字' : '拖动'}`} data-testid="ink-text-highlight"><Sym name="text_cursor" size={18} /><span>文字荧光笔</span></ToggleButton>
          <ToggleButton id="highlight" aria-label={`自由荧光笔（画一笔后返回${ink.defaultTool === 'read' ? '选字' : '拖动'}）`} data-testid="ink-highlight"><Sym name="highlighter" size={18} /><span>自由荧光笔</span></ToggleButton>
          <ToggleButton id="erase" aria-label="橡皮擦（整笔）" data-testid="ink-erase"><Sym name="eraser" size={18} /></ToggleButton>
        </ToggleButtonGroup>
        <Button isIconOnly variant="tertiary" aria-label="撤销批注" data-testid="ink-undo" isDisabled={!ink.canUndo || disabled} onPress={ink.undo}><Sym name="undo" size={18} /></Button>
        <Button isIconOnly variant="tertiary" aria-label="重做批注" data-testid="ink-redo" isDisabled={!ink.canRedo || disabled} onPress={ink.redo}><Sym name="redo" size={18} /></Button>
      </div>
      </div>
      {ink.error ? <div className="ink-toolbar__hint" role="alert"><span className="text-danger">{ink.error}<Button size="sm" variant="tertiary" onPress={ink.retry}>重试</Button></span></div>
        : <span className="sr-only" role="status">{ink.status}</span>}
      {showHighlights && <div className="ink-excerpts" data-testid="ink-excerpt-list">
        {!highlights.length && <p>还没有文字高亮。选择「文字荧光笔」，拖过要标记的文字。</p>}
        {highlights.map((stroke) => {
          const a = stroke.anchor!;
          return <div key={stroke.id} className="ink-excerpt">
            <span>{a.unitLabel}</span><mark>{a.exact}</mark>
            <Button size="sm" variant="secondary" data-testid="ink-excerpt-ask" onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              useSelectionAsk.getState().showBar(
                { text: a.exact, source: a.source, unit: a.unit, unitLabel: a.unitLabel, annotation: 'highlight' },
                { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.bottom + 8) },
              );
            }}>引用提问</Button>
            <Button size="sm" variant="tertiary" aria-label={`删除高亮：${a.exact.slice(0, 20)}`} onPress={() => ink.commit({ add: [], remove: [stroke] })}>删除</Button>
          </div>;
        })}
      </div>}
    </div>
  );
}

const SavedStroke = memo(function SavedStroke({ stroke }: { stroke: InkStroke }) {
  return <svg viewBox={`0 0 1000 ${stroke.height}`} preserveAspectRatio="none" aria-hidden="true" data-ink-stroke={stroke.id}>
    <path d={inkPath(stroke)} fill={stroke.color} opacity={inkOpacity(stroke)} />
  </svg>;
});

/** 挂在页面/段落内部，随正文滚动；SVG 向量层不分配整篇文档大小的位图。 */
export function InkLayer({ surface, disabled = false }: { surface: string; disabled?: boolean }) {
  const ink = useMaterialInk();
  const saved = ink.strokes.get(surface) ?? EMPTY;
  const [resolved, setResolved] = useState<InkStroke[]>(EMPTY);
  const strokes = useMemo(() => [...saved.filter((s) => !s.anchor), ...resolved], [saved, resolved]);
  const active = ink.ready && !disabled && ink.tool !== 'read' && ink.tool !== 'pan';
  const preview = useRef<SVGPathElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const previewSvg = useRef<SVGSVGElement>(null);
  const gesture = useRef<{ id: number; stroke: InkStroke; erased: Set<string>; last: InkPoint; rect: DOMRect; tool: InkTool;
    text?: { index: TextIndex; start: number; end: number; at?: { x: number; y: number } } } | null>(null);
  const frame = useRef(0);

  const cancel = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    // 抬笔后的掌触保护只属于触控笔，不能吞掉电容笔/手指连续书写的下一笔。
    const id = gesture.current?.id;
    if (id !== undefined) {
      ink.input.endPen(id);
      if (ink.input.drawing?.id === id) ink.input.drawing = null;
    }
    gesture.current = null;
    preview.current?.setAttribute('d', '');
    layer.current?.querySelectorAll<SVGSVGElement>('[data-ink-stroke]').forEach((el) => { el.style.visibility = ''; });
  }, [ink.input]);
  useEffect(() => cancel, [cancel, active, ink.tool, ink.finger]);

  // 只观察正文：PDF 延迟装载 / 字体就绪 / 文本重排时重建矩形，绝不改写源 DOM。
  useEffect(() => {
    const host = layer.current?.parentElement;
    if (!host || !saved.some((s) => s.anchor)) { setResolved(EMPTY); return; }
    let frame = 0;
    const update = () => {
      frame = 0;
      const index = indexText(host), bounds = host.getBoundingClientRect();
      if (!bounds.width) return;
      setResolved(saved.flatMap((s) => {
        if (!s.anchor) return [];
        const range = resolveTextAnchor(index.text, s.anchor);
        return range ? [{ ...s, height: bounds.height / bounds.width * 1000, rects: textRects(index, range.start, range.end, host) }] : [];
      }));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const resize = new ResizeObserver(schedule);
    const mutation = new MutationObserver((changes) => {
      if (changes.some((c) => !(c.target instanceof Element ? c.target : c.target.parentElement)?.closest('.ink-layer'))) schedule();
    });
    resize.observe(host);
    mutation.observe(host, { childList: true, subtree: true, characterData: true });
    document.fonts.addEventListener('loadingdone', schedule);
    schedule();
    return () => { resize.disconnect(); mutation.disconnect(); document.fonts.removeEventListener('loadingdone', schedule); cancelAnimationFrame(frame); };
  }, [saved]);

  const point = (e: Pick<PointerEvent, 'clientX' | 'clientY' | 'pressure' | 'pointerType'>, rect: DOMRect, height = rect.height / rect.width * 1000): InkPoint => ({
    x: Math.max(0, Math.min(1000, (e.clientX - rect.left) / rect.width * 1000)),
    y: Math.max(0, Math.min(height, (e.clientY - rect.top) / rect.height * height)),
    pressure: e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5,
  });
  const updateText = () => {
    const g = gesture.current;
    if (!g?.text?.at) return;
    const hit = hitText(g.text.index, g.text.at.x, g.text.at.y, Infinity);
    g.text.at = undefined;
    if (!hit) return;
    const start = Math.min(g.text.start, hit.start), end = Math.max(g.text.end, hit.end);
    const host = layer.current!.parentElement!;
    g.stroke.anchor = makeTextAnchor(g.text.index, start, end, host, surface);
    g.stroke.rects = textRects(g.text.index, start, end, host);
  };
  const paint = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      updateText();
      const g = gesture.current;
      if (g && g.tool !== 'erase') preview.current?.setAttribute('d', inkPath(g.stroke, false));
    });
  };
  const capture = (e: PointerEvent) => {
    try { layer.current?.setPointerCapture(e.pointerId); } catch { /* 合成事件没有活动指针 */ }
  };
  const down = (e: PointerEvent) => {
    if (!active || e.button !== 0) return;
    if (ink.tool === 'smart' && e.pointerType !== 'pen') return;
    if (e.pointerType === 'touch' && ink.input.isBlockedTouch(e.pointerId)) return;
    if (e.pointerType === 'touch' && !ink.finger && ink.tool !== 'text-highlight' && ink.tool !== 'highlight') return;
    if (gesture.current || ink.input.drawing || (e.pointerType === 'touch' && !e.isPrimary)) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = layer.current!.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const host = layer.current!.parentElement!;
    const index = ink.tool === 'text-highlight' ? indexText(host) : undefined;
    const hit = index ? hitText(index, e.clientX, e.clientY) : null;
    if (index && !hit) { ink.setTool(ink.defaultTool); return; }
    const p = point(e, rect);
    const stroke: InkStroke = {
      id: uuid(), materialId: ink.materialId, surface,
      tool: ink.tool === 'highlight' || index ? 'highlight' : 'pen', color: ink.color,
      width: ink.width * (ink.tool === 'highlight' ? 6 : 1) * 1000 / rect.width,
      height: rect.height / rect.width * 1000, points: [p], createdAt: Date.now(),
      renderer: 'freehand-v1', nib: ink.nib, opacity: ink.opacity, smoothing: ink.smoothing,
      input: e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse',
      ...(index && hit ? { anchor: makeTextAnchor(index, hit.start, hit.end, host, surface), rects: textRects(index, hit.start, hit.end, host) } : {}),
    };
    gesture.current = { id: e.pointerId, stroke, erased: new Set(), last: p, rect, tool: ink.tool,
      ...(index && hit ? { text: { index, ...hit } } : {}) };
    ink.input.drawing = { id: e.pointerId, type: e.pointerType, cancel };
    previewSvg.current?.setAttribute('viewBox', `0 0 1000 ${stroke.height}`);
    preview.current?.setAttribute('fill', stroke.color);
    preview.current?.setAttribute('opacity', String(inkOpacity(stroke)));
    capture(e);
    if (ink.tool === 'erase') erase(p);
    else paint();
  };
  const erase = (p: InkPoint) => {
    const g = gesture.current!;
    for (const s of strokes) {
      // 各笔高度来自书写时的布局；命中也投回那一笔自己的坐标系。
      const scale = s.height / g.stroke.height;
      if (!g.erased.has(s.id) && hitsInk(s, { ...g.last, y: g.last.y * scale }, { ...p, y: p.y * scale }, 12 * 1000 / g.rect.width)) {
        g.erased.add(s.id);
        layer.current?.querySelector<SVGSVGElement>(`[data-ink-stroke="${CSS.escape(s.id)}"]`)?.style.setProperty('visibility', 'hidden');
      }
    }
    g.last = p;
  };
  const move = (e: PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    e.preventDefault();
    // 工具栏换行、滚动或缩放后仍投回这一笔的坐标系，不能一直使用落笔时的屏幕位置。
    const rect = layer.current!.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    g.rect = rect;
    if (g.text) {
      g.text.at = { x: e.clientX, y: e.clientY };
      paint();
      return;
    }
    // Safari 旧版没有 coalesced events；空数组也必须回退到当前采样。
    const coalesced = e.getCoalescedEvents?.() ?? [];
    for (const event of coalesced.length ? coalesced : [e]) {
      const p = point(event, rect, g.stroke.height);
      if (g.tool === 'erase') erase(p);
      else if (Math.hypot(p.x - g.last.x, p.y - g.last.y) > (e.type === 'pointerup' ? 0 : 0.1 * 1000 / rect.width)) {
        g.stroke.points.push(p); g.last = p;
      }
    }
    paint();
  };
  const up = (e: PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    move(e);
    updateText(); // 抬手必须同步使用最终落点，不能等下一帧再保存。
    const oneShotHighlight = g.tool === 'highlight' || g.tool === 'text-highlight';
    ink.commit(g.tool === 'erase' ? { add: [], remove: saved.filter((s) => g.erased.has(s.id)) } : { add: [g.stroke], remove: [] });
    cancel();
    // 荧光笔是一次性动作：否则用户画完后继续滑页，会不断留下新的荧光笔迹。
    if (oneShotHighlight) ink.setTool(ink.defaultTool);
  };
  // 智能态覆盖层不拦截鼠标选字；在正文父节点接收笔事件并捕获后续笔画。
  useEffect(() => {
    const host = layer.current?.parentElement;
    if (!host || !active) return;
    const abort = (e: PointerEvent) => {
      if (gesture.current?.id !== e.pointerId) return;
      const oneShot = gesture.current.tool === 'highlight' || gesture.current.tool === 'text-highlight';
      cancel();
      if (oneShot) ink.setTool(ink.defaultTool);
    };
    host.addEventListener('pointerdown', down);
    host.addEventListener('pointermove', move);
    host.addEventListener('pointerup', up);
    host.addEventListener('pointercancel', abort);
    host.addEventListener('lostpointercapture', abort);
    return () => {
      host.removeEventListener('pointerdown', down); host.removeEventListener('pointermove', move);
      host.removeEventListener('pointerup', up); host.removeEventListener('pointercancel', abort);
      host.removeEventListener('lostpointercapture', abort);
    };
  });
  return <div ref={layer} className="ink-layer" data-active={active && ink.tool !== 'smart' || undefined} data-testid="ink-layer" data-ink-surface={surface}
    data-tool={active ? ink.tool : undefined} onContextMenu={(e) => { if (active) e.preventDefault(); }}>
    {strokes.map((stroke) => <SavedStroke key={stroke.id} stroke={stroke} />)}
    <svg ref={previewSvg} preserveAspectRatio="none" aria-hidden="true"><path ref={preview} /></svg>
  </div>;
}
