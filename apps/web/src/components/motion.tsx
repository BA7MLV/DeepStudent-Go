import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { Sym } from '../ui/icons';
import { prefersReducedMotion } from '../utils/motion';
import { softEdgeStyle, softEdgeWindow, STREAM_REVEAL } from '../utils/streamReveal';
import { useMarkdownStreaming } from './markdown/streaming';

/**
 * 新消息入场动画的 key 跟踪（配 .t-msg-enter，见 transitions.css）。
 *
 * 只有**尾部追加**的消息才播一次上浮淡入：发出去的那条提问 + 紧跟上屏的助手占位
 * 是同批追加的，一起入场。这些情况都不播：
 *   - 首帧（整表当基线）；
 *   - 换会话（上一轮已有内容又换了 `resetKey`）；
 *   - 向上加载更早的消息（头部插入）；
 *   - 一次冒出太多条（> 3）：那是载入一整段历史，不是刚发出的一两条。
 * 草稿态首问是例外：CourseChat 的会话懒创建，`activeId` 会从 null 变成真实 id，
 * 它其实是「新建会话 + 追加两条」，要播。
 *
 * 播完 ~700ms 后把 key 移出集合、class 随之摘掉。这一步不能省：VirtualMessages
 * 会把滚出视口的消息卸载、滚回来再挂载，class 留在元素上就会让历史消息重播入场。
 *
 * 返回值是「当前正在入场的 key 集合」，调用方按它决定挂不挂 class。
 */
export function useMessageEnter(keys: string[], resetKey?: unknown): ReadonlySet<string> {
  // sig 是 keys 的内容签名：effect 依赖它而不是每次渲染都变的新数组
  const sig = keys.join('\u0001');
  const prev = useRef<{ reset?: unknown; keys: string[] } | null>(null);
  const [entering, setEntering] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const last = prev.current;
    prev.current = { reset: resetKey, keys };
    if (last === null) return;
    // 换会话：上一轮已经有内容又换了 resetKey，是整表替换，不是「新消息」。
    // 例外是草稿态首问：CourseChat 的会话是懒创建的，发第一句时 activeId 会从
    // null 变成真实 id —— 那是「新建会话」，恰恰要播入场。
    if (last.reset !== resetKey && last.reset != null) return;
    if (keys.length <= last.keys.length) return;
    if (!last.keys.every((k, i) => k === keys[i])) return;
    const fresh = keys.slice(last.keys.length);
    if (fresh.length > 3) return;
    setEntering(new Set(fresh));
    const t = window.setTimeout(() => {
      setEntering((s) => {
        const next = new Set(s);
        for (const k of fresh) next.delete(k);
        return next;
      });
    }, 700);
    return () => window.clearTimeout(t);
    // sig 已经代表了 keys 的内容，keys 不必进依赖（数组字面量每次都是新引用）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, resetKey]);

  return entering;
}

/** transitions.dev 31 的 twinkle 相位表：第 idx 个点的延迟序号（0..15）。 */
const MATRIX_TWINKLE = [7, 2, 11, 5, 14, 9, 0, 12, 3, 15, 6, 10, 13, 1, 8, 4];

/**
 * 31 Matrix dot loader — 4×4 的 2px 点阵脉冲。「待回复」用它做「正在准备」的微动效：
 * 比转圈安静，能和旁边那行 shimmer 文案并排。
 *
 * 每个点的相位序号写在 `--r` 上，延迟由 CSS 摊到一个脉冲周期里
 * （`animation-delay: calc(var(--r) * var(--matrix-cycle) / 16)`）—— 周期是语义 token，
 * 改 --matrix-cycle 时这里一个字都不用动。
 */
export function MatrixDots({ className }: { className?: string }) {
  return (
    <span className={className ? `t-matrix ${className}` : 't-matrix'} data-variant="twinkle" aria-hidden="true">
      {Array.from({ length: 16 }, (_, i) => (
        <i key={i} style={{ ['--r' as string]: MATRIX_TWINKLE.indexOf(i) }} />
      ))}
    </span>
  );
}

/** 读取 :root 上的 motion token（毫秒），保持 JS 计时与 CSS 变量同步。
 *  构建压缩会把 150ms 改写成 .15s，这里兼容 s / ms 两种单位。 */
export const ms = (name: string, fb: number): number => {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const v = parseFloat(raw);
  if (!Number.isFinite(v)) return fb;
  return raw.endsWith('ms') ? v : raw.endsWith('s') ? v * 1000 : v;
};

/** 16 Tabs sliding — React Aria 负责选择与键盘操作，滑块只负责视觉反馈。 */
export function useSlidingTabs(selectedKey: string) {
  const barRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);

  const moveToSelected = useCallback((animate: boolean) => {
    const bar = barRef.current;
    const pill = pillRef.current;
    const tab = bar?.querySelector<HTMLElement>('.t-tab[aria-checked="true"], .t-tab[aria-pressed="true"], .t-tab[aria-selected="true"]');
    if (!pill || !tab) return;
    const previous = pill.style.transition;
    if (!animate) pill.style.transition = 'none';
    pill.style.transform = `translateX(${tab.offsetLeft}px)`;
    pill.style.width = `${tab.offsetWidth}px`;
    if (!animate) {
      void pill.offsetWidth;
      pill.style.transition = previous;
    }
  }, []);

  useLayoutEffect(() => {
    moveToSelected(false);
    const bar = barRef.current;
    if (!bar) return;
    // 同时覆盖窗口、字体缩放与容器布局变化，不从 0 宽度播放首帧。
    const observer = new ResizeObserver(() => moveToSelected(false));
    observer.observe(bar);
    for (const tab of bar.querySelectorAll('.t-tab')) observer.observe(tab);
    return () => observer.disconnect();
  }, [moveToSelected]);

  useLayoutEffect(() => moveToSelected(true), [selectedKey, moveToSelected]);

  return { barRef, pillRef };
}

/**
 * 04 Text states swap — 状态文案原地交换（旧文上飘模糊退出，新文从下方进入）。
 * 文本完全由 JS 管理（React 只渲染首帧），prop 变化时走三段式：
 * is-exit → 换文本 + is-enter-start → reflow → 去掉 is-enter-start。
 */
export function TextSwap({
  text,
  className,
  style,
}: {
  text: string;
  className?: string;
  style?: CSSProperties;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const shownRef = useRef(text);
  // React 永不更新这个文本节点，避免 reconciliation 绕过动画直接改写 textContent
  const [initial] = useState(text);

  useEffect(() => {
    const el = ref.current;
    if (!el || text === shownRef.current) return;
    // Reduced motion must not leave the old label invisible during the swap delay.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = text;
      shownRef.current = text;
      return;
    }
    const dur = ms('--text-swap-dur', 150);
    el.classList.add('is-exit');
    const t = window.setTimeout(() => {
      el.textContent = text;
      shownRef.current = text;
      el.classList.remove('is-exit');
      el.classList.add('is-enter-start');
      void el.offsetHeight; // force reflow so the next change transitions
      el.classList.remove('is-enter-start');
    }, dur);
    return () => {
      clearTimeout(t);
      el.classList.remove('is-exit');
    };
  }, [text]);

  return (
    <span ref={ref} className={className ? `t-text-swap ${className}` : 't-text-swap'} style={style}>
      {initial}
    </span>
  );
}

/**
 * 28 Thinking states — agent 状态行：持有期间 shimmer，切换时旧行上飘退出、
 * 新行从下方进入。子节点全部 JS 管理（隐藏 sizer 撑住宽度，文案行绝对定位）。
 */
export function ThinkLine({
  text,
  className,
  style,
}: {
  text: string;
  className?: string;
  style?: CSSProperties;
}) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const liveRef = useRef<HTMLSpanElement | null>(null);
  const shownRef = useRef(text);
  const timersRef = useRef<number[]>([]);

  // 挂载：建 sizer + 第一行文案；卸载：清空
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const sizer = document.createElement('span');
    sizer.className = 't-think-sizer';
    sizer.setAttribute('aria-hidden', 'true');
    sizer.textContent = shownRef.current;
    const line = document.createElement('span');
    line.className = 't-think-text';
    line.textContent = shownRef.current;
    line.setAttribute('data-text', shownRef.current);
    box.append(sizer, line);
    liveRef.current = line;
    return () => {
      timersRef.current.forEach(clearTimeout);
      timersRef.current = [];
      box.innerHTML = '';
      liveRef.current = null;
    };
  }, []);

  // text 变化：旧行 is-exit，新行 is-enter-start → reflow → 释放
  useEffect(() => {
    const box = boxRef.current;
    const live = liveRef.current;
    if (!box || !live || text === shownRef.current) return;
    shownRef.current = text;
    const swap = ms('--think-swap', 150);
    const gap = ms('--think-gap', 50);
    const timers = timersRef.current;

    live.classList.add('is-exit');

    const next = document.createElement('span');
    next.className = 't-think-text is-enter-start';
    next.textContent = text;
    next.setAttribute('data-text', text);
    box.appendChild(next);
    liveRef.current = next;

    // sizer 始终持有最长状态，保证盒子宽度不在 swap 中途变化
    const sizer = box.querySelector('.t-think-sizer');
    if (sizer && text.length > (sizer.textContent?.length ?? 0)) sizer.textContent = text;

    const release = () => {
      void next.offsetWidth; // flush the enter-start rest state
      next.classList.remove('is-enter-start');
    };
    if (gap > 0) timers.push(window.setTimeout(release, gap));
    else release();

    timers.push(
      window.setTimeout(() => {
        live.remove();
      }, swap + gap),
    );
  }, [text]);

  return (
    <span
      ref={boxRef}
      className={className ? `t-think ${className}` : 't-think'}
      style={{ textAlign: 'left', ...style }}
      role="status"
    />
  );
}

type Bezier = readonly [number, number, number, number];

/** --reason-ease 的 JS 版：只认 cubic-bezier(...) 与常见关键字，其余回落参考值。 */
function parseReasonEase(raw: string): Bezier {
  const cubic = /cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/.exec(raw);
  if (cubic) {
    const p = cubic.slice(1, 5).map(Number);
    if (p.length === 4 && p.every(Number.isFinite)) return p as unknown as Bezier;
  }
  switch (raw.trim()) {
    case 'linear':
      return [0, 0, 1, 1];
    case 'ease':
      return [0.25, 0.1, 0.25, 1];
    case 'ease-in':
      return [0.42, 0, 1, 1];
    case 'ease-out':
      return [0, 0, 0.58, 1];
    case 'ease-in-out':
      return [0.42, 0, 0.58, 1];
    default:
      return [0.22, 1, 0.36, 1];
  }
}

/** 三次贝塞尔在某一轴上的分量：((A·t + B)·t + C)·t。 */
function bezierAxis(a: number, b: number, t: number): number {
  return ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
}

/** 给定 x 轴进度，返回 cubic-bezier 的 y 轴进度（牛顿迭代反解 t）。 */
function bezierProgress([x1, y1, x2, y2]: Bezier, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let t = x;
  for (let i = 0; i < 5; i++) {
    const dx = bezierAxis(x1, x2, t) - x;
    if (Math.abs(dx) < 1e-4) break;
    const slope = 3 * (1 - 3 * x2 + 3 * x1) * t * t + 2 * (3 * x2 - 6 * x1) * t + 3 * x1;
    if (Math.abs(slope) < 1e-6) break;
    t -= dx / slope;
  }
  return bezierAxis(y1, y2, Math.min(1, Math.max(0, t)));
}

/**
 * 29 Reasoning stream — 实时 transcript 的自动跟随。
 *
 * 参考片段用 transform 把静态 transcript 每 --reason-hold 向上送 --reason-lines 行，
 * 并克隆一份循环。实时正文有两个约束让它不能照搬：
 *  - 内容只增不改，克隆会让读屏把整段念两遍；
 *  - 用户要能自己滚回去读，transform 会把 wheel / touch / 键盘滚动全挡掉。
 *
 * 所以这里保留原生 scrollTop，只借它的**节奏**：落后不超过两步时，每步之后停
 * --reason-hold，再用 --reason-step / --reason-ease 补间到当前底部；落后超过两步
 * （模型吐得比补间快）就不再等，立刻追上去 —— 最新一行不该被关在视口外。
 * 用户往上滚时 `stickRef` 会被置 false，补间立即停。
 */
export function useReasoningStream(
  elRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  stickRef: MutableRefObject<boolean>,
  revision: string,
  activity?: unknown,
): () => void {
  const clock = useRef({ timer: 0, raf: 0, running: false, last: 0 });

  const stop = useCallback(() => {
    const c = clock.current;
    if (c.timer) window.clearTimeout(c.timer);
    if (c.raf) cancelAnimationFrame(c.raf);
    c.timer = 0;
    c.raf = 0;
    c.running = false;
  }, []);

  // 收起 / 思考结束：半途的补间不该继续跑
  useEffect(() => {
    if (enabled) return;
    stop();
    clock.current.last = 0;
  }, [enabled, stop]);

  // 卸载
  useEffect(() => stop, [stop]);

  useEffect(() => {
    if (!enabled) return;
    const el = elRef.current;
    if (!el || !stickRef.current) return;
    // 收窄后的引用：TS 不会把窄化带进下面延迟执行的函数声明里
    const host = el;
    const c = clock.current;

    const root = getComputedStyle(document.documentElement);
    const stepMs = ms('--reason-step', 500);
    const holdMs = ms('--reason-hold', 840);
    const lines = parseFloat(root.getPropertyValue('--reason-lines')) || 2;
    const lineH = parseFloat(getComputedStyle(host).lineHeight) || 18;
    const ease = parseReasonEase(root.getPropertyValue('--reason-ease'));
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const bottom = () => host.scrollHeight - host.clientHeight;

    function run() {
      c.timer = 0;
      if (!stickRef.current) return;
      const to = bottom();
      const from = host.scrollTop;
      if (to - from <= 0.5) return;

      if (reduced || stepMs <= 0) {
        host.scrollTop = to;
        c.last = performance.now();
        return;
      }

      c.running = true;
      const started = performance.now();
      const frame = (now: number) => {
        if (!stickRef.current) {
          c.running = false;
          c.raf = 0;
          return;
        }
        const p = Math.min(1, (now - started) / stepMs);
        host.scrollTop = from + (to - from) * bezierProgress(ease, p);
        if (p < 1) {
          c.raf = requestAnimationFrame(frame);
          return;
        }
        c.running = false;
        c.raf = 0;
        // 参考片段把 --reason-hold 当作「一步走完之后的停顿时长」，
        // 所以节拍从落点起算，而不是从起跑起算。
        c.last = performance.now();
        // 补间途中到达的 token 会让底部继续往下长：跑完再看一眼，
        // 还落后就进入下一步（快模型下这等于连续跟随，慢模型下才是停顿）。
        queue();
      };
      c.raf = requestAnimationFrame(frame);
    }

    function queue() {
      if (c.running || c.timer || !stickRef.current) return;
      const distance = bottom() - host.scrollTop;
      if (distance <= 0.5) return;
      // 落后超过两步：最新几行已经被关在视口外，别再等 hold，立刻补上去。
      // 恰好一两条时按参考节奏走：每 --reason-hold 一步。
      const wait = distance > lineH * lines * 2
        ? 0
        : Math.max(0, holdMs - (performance.now() - c.last));
      c.timer = window.setTimeout(run, wait);
    }

    queue();
    // 依赖只要求「有新 token / 重新展开」时再排一步；运行中的补间不能被下一个
    // token 取消（那会让滚动每帧重启），所以这个 effect 不返回清理函数 ——
    // 取消统一由 enabled 的翻转与 stop 负责。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, activity, enabled, elRef, stickRef, stop]);

  return stop;
}

// Whitespace alone treats a whole Chinese paragraph as one word: only its
// first token would animate. Segment words without splitting emoji/surrogates.
const streamWords = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'word' }) : undefined;

/** 30 Streaming text 的 Soft edge 半边：只有前沿后 softEdgeWindow() 个字母带样式，
 *  其余保持普通文本节点 —— 落定的字永远是裸文本，重渲染也不会重播。 */
function SoftEdgeChildren({ front, children }: { front: number; children?: ReactNode }) {
  const parts: ReactNode[] = [];
  let key = 0;
  let letter = 0;
  for (const child of Array.isArray(children) ? children : [children]) {
    if (typeof child !== 'string') {
      if (child != null && child !== false) parts.push(child);
      continue;
    }
    const words = streamWords ? Array.from(streamWords.segment(child), part => part.segment) : [child];
    for (const word of words) {
      if (!word) continue;
      if (/^\s+$/.test(word)) {
        parts.push(word);
        continue;
      }
      const letters = Array.from(word);
      const styled = letters.filter((_, i) => front - (letter + i) < softEdgeWindow()).length;
      if (styled === 0) {
        parts.push(word);
        letter += letters.length;
        continue;
      }
      // 单词内字母拆 span：普通前缀合并成一个文本节点，尾部窗口逐字上色
      const wordParts: ReactNode[] = [];
      let plain = '';
      letters.forEach((ch, i) => {
        const distance = front - (letter + i);
        if (distance >= softEdgeWindow()) {
          plain += ch;
          return;
        }
        if (plain) {
          wordParts.push(plain);
          plain = '';
        }
        const { opacity, hue, mix } = softEdgeStyle(distance);
        wordParts.push(
          <span
            key={`l${letter + i}`}
            className="t-stream-l"
            style={{
              opacity,
              color: mix > 0.005
                ? `color-mix(in oklab, oklch(var(--soft-tint-l) var(--soft-tint-c) ${hue.toFixed(1)}) ${(mix * 100).toFixed(1)}%, currentColor)`
                : undefined,
            }}
          >
            {ch}
          </span>,
        );
      });
      if (plain) wordParts.push(plain);
      letter += letters.length;
      // 只有还带着样式的词才 nowrap：落定后的词不挂该属性，换行与历史消息一致
      parts.push(<span key={`w${key++}`} className="t-stream-w" data-tail={styled > 0 ? 'true' : undefined}>{wordParts}</span>);
    }
  }
  return <>{parts}</>;
}

/** 段落里的字母总数（字符串子节点），供前沿计算。 */
function countStreamLetters(children?: ReactNode): number {
  let total = 0;
  for (const child of Array.isArray(children) ? children : [children]) {
    if (typeof child !== 'string') continue;
    for (const word of streamWords ? Array.from(streamWords.segment(child), part => part.segment) : [child]) {
      if (!/^\s+$/.test(word)) total += Array.from(word).length;
    }
  }
  return total;
}

export function StreamParagraph({ children }: { children?: ReactNode }) {
  const streaming = useMarkdownStreaming();
  // 减少动态效果：不做前沿渐显，字母到达即完整可见（位置式样式本来就是静态的，
  // 这里直接走普通文本分支，连 span 都不建）
  const revealed = streaming && !prefersReducedMotion();
  // 前沿 = 段落字母数；段落停止生长后前沿按释放速率继续推进，越过最后一个
  // 字母直到染色窗口整体清空 —— 已写完的段落不会把尾部留在半透明里
  const grow = useRef({ total: -1, at: 0 });
  const total = revealed ? countStreamLetters(children) : 0;
  if (revealed && total !== grow.current.total) {
    grow.current = { total, at: performance.now() };
  }
  const front = revealed
    ? total + ((performance.now() - grow.current.at) / 1000) * STREAM_REVEAL.speed
    : 0;
  return (
    <p className="t-stream">
      {revealed ? <SoftEdgeChildren front={front}>{children}</SoftEdgeChildren> : children}
    </p>
  );
}

/** 等待图形的曲线参数（r = cos 3θ 的三瓣玫瑰线），64 单位见方的名义坐标。 */
const ROSE = { radius: 26, guideWidth: 2.4, guideAlpha: 0.18, trail: 1.6, speed: 2 } as const;

/**
 * 等待态的玫瑰线图形（30 Streaming text 配套的「思考中」figure）：
 * 整条曲线以 18% 墨色做向导，一个点以 2 rad/s 沿线行进，身后 1.6 rad 渐隐的
 * 尾迹 —— 一条线而非带尾巴的球。画布以 2–3x 密度光栅化，颜色只取文本墨色，
 * 主题切换由 documentElement 的类变化触发重读。
 *
 * 减少动态效果时只画静止的玫瑰与点，不跑循环。
 */
export function ThinkingRose() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let ink = getComputedStyle(canvas).color;
    let size = 0;
    let raf = 0;
    let previous = 0;

    const paint = (t: number) => {
      if (!size) return;
      ctx.clearRect(0, 0, size, size);
      const unit = size / 64;
      const cx = size / 2;
      const cy = size / 2;
      const point = (theta: number) => {
        const r = Math.cos(3 * theta) * ROSE.radius;
        return [cx + r * Math.cos(theta) * unit, cy + r * Math.sin(theta) * unit] as const;
      };
      // 向导：整条曲线，18% 墨色
      ctx.globalAlpha = ROSE.guideAlpha;
      ctx.lineWidth = ROSE.guideWidth * unit;
      ctx.lineCap = 'round';
      ctx.strokeStyle = ink;
      ctx.beginPath();
      for (let i = 0; i <= 180; i++) {
        const [x, y] = point((i / 180) * Math.PI);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      // 尾迹：从尾（s=0，几乎透明、极细）到头（s=1，实墨、最粗），分段逼近
      const head = t * ROSE.speed;
      const STEPS = 24;
      for (let i = 1; i <= STEPS; i++) {
        const s = i / STEPS;
        const [x0, y0] = point(head - ROSE.trail * (1 - (i - 1) / STEPS));
        const [x1, y1] = point(head - ROSE.trail * (1 - s));
        ctx.globalAlpha = Math.pow(s, 1.8);
        ctx.lineWidth = (0.4 + 7 * Math.pow(s, 0.9)) * unit;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };

    const tick = (now: number) => {
      const t = (now - previous) / 1000;
      paint(t);
      raf = requestAnimationFrame(tick);
    };

    const resize = () => {
      const box = canvas.getBoundingClientRect();
      if (!box.width) return;
      // 2x 起步、封顶 3x：密度太低曲线会糊，太高在小尺寸上是浪费
      const dpr = Math.min(3, Math.max(2, devicePixelRatio || 1));
      const px = Math.round(box.width * dpr);
      if (canvas.width !== px) {
        canvas.width = px;
        canvas.height = px;
      }
      size = px;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      size = box.width;
      if (reduced) paint(0);
    };

    const paletteObserver = new MutationObserver(() => {
      ink = getComputedStyle(canvas).color;
      if (reduced) paint(0);
    });
    paletteObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    const sizeObserver = new ResizeObserver(resize);
    sizeObserver.observe(canvas);
    resize();
    if (!reduced) {
      previous = performance.now();
      raf = requestAnimationFrame(tick);
    }
    return () => {
      cancelAnimationFrame(raf);
      sizeObserver.disconnect();
      paletteObserver.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className="t-rose" data-testid="thinking-rose" aria-hidden="true" />;
}

/** 条件翻假后再保留 `holdMs` 毫秒，给退出动画一个播放窗口。 */
export function useExitHold(active: boolean, holdMs: number): boolean {
  const [held, setHeld] = useState(active);
  useEffect(() => {
    if (active) {
      setHeld(true);
      return;
    }
    const timer = window.setTimeout(() => setHeld(false), holdMs);
    return () => window.clearTimeout(timer);
  }, [active, holdMs]);
  return held;
}

/**
 * 「待回复」占位：一轮提问发出后、首个 token 到达之前，助手气泡里的等待态。
 *
 * 图形是玫瑰线（见 ThinkingRose），文案沿用 Shimmer 扫光 —— 首个 chunk 在
 * 300ms 内到达时入场动画还没开始（`--pending-skip` 延迟），整个等待态直接跳过。
 * `exiting` 期间只播 200ms 的淡出，文字随后从同一位置开始出现。
 */
export function PendingReply({ label = '正在等待回复…', exiting = false }: { label?: string; exiting?: boolean }) {
  return (
    <span className="t-pending" role="status" data-state={exiting ? 'exit' : undefined}>
      <ThinkingRose />
      <Shimmer text={label} />
    </span>
  );
}

/**
 * 10 Success check — 完成时刻：fade + rotate + Y-bob + 描边绘制。
 * stroke-dasharray 在挂载时用 getTotalLength() 动态校准（文档推荐方式二）。
 * 挂载即出现：effect 里把 data-state 从 out 翻到 in 触发 keyframes。
 */
export function SuccessCheck({
  size = 14,
  color = '#52c41a',
  style,
}: {
  size?: number;
  color?: string;
  style?: CSSProperties;
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    const path = el?.querySelector<SVGPathElement>('svg path');
    if (!el || !path) return;
    const len = Math.ceil(path.getTotalLength()) + 1;
    path.style.strokeDasharray = String(len);
    path.style.strokeDashoffset = String(len);
    el.setAttribute('data-state', 'in');
  }, []);

  return (
    <span
      ref={ref}
      className="t-success-check"
      data-state="out"
      aria-hidden="true"
      style={{ ['--check-y-amount' as string]: '8px', verticalAlign: '-2px', ...style }}
    >
      <Sym name="check" size={size} style={{ color }} />
    </span>
  );
}

/**
 * 09 Icon swap — 同一格子里交叉淡入淡出两个图标（chevron ⇄ 箭头、发送 ⇄ 停止）。
 * 两个分支必须同时在 DOM 里，React 只负责按 `when` 决定哪个格子在前，
 * 真正的进出场由 .t-icon-swap 的 data-state 插值。
 *
 * `a` / `b` 是两个分支；`active` 决定当前显示哪一个。分支内容变化时
 * React 会重排，但 data-state 不变，所以动画只在 active 翻转时播放一次。
 */
export function IconSwap({
  a,
  b,
  active = 'a',
  className,
  style,
}: {
  a: ReactNode;
  b: ReactNode;
  /** 'a' 显示 a，'b' 显示 b */
  active?: 'a' | 'b';
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      className={className ? `t-icon-swap ${className}` : 't-icon-swap'}
      data-state={active}
      style={style}
      aria-hidden="true"
    >
      <span className="t-icon" data-icon="a">
        {a}
      </span>
      <span className="t-icon" data-icon="b">
        {b}
      </span>
    </span>
  );
}

/**
 * 02 Number pop-in — 数字变化时逐位重新入场（带模糊与位移）。
 * 数字串由 JS 拆成 .t-digit，末两位打 data-stagger 让它们依次滞后；
 * 重放走「去 class → 换内容 → reflow → 加 class」四步。
 *
 * `text` 变化才重放；同一串内容重复渲染不会闪。
 */
export function NumberPop({
  text,
  className,
  style,
}: {
  text: string | number;
  className?: string;
  style?: CSSProperties;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const shownRef = useRef(String(text));

  /** 铺一遍数字。animate=false 时只建 DOM 不挂 is-animating。 */
  const paint = (el: HTMLElement, str: string, animate: boolean) => {
    if (animate) el.classList.remove('is-animating');
    el.replaceChildren();
    const chars = [...str];
    chars.forEach((ch, i) => {
      const span = document.createElement('span');
      span.className = 't-digit';
      span.textContent = ch;
      if (i === chars.length - 2) span.dataset.stagger = '1';
      else if (i === chars.length - 1) span.dataset.stagger = '2';
      el.appendChild(span);
    });
    if (!animate) return;
    void el.offsetHeight; // force reflow so the animation replays
    el.classList.add('is-animating');
  };

  // 挂载：铺首帧数字，不播入场（挂载本身不是「一次更新」）
  useEffect(() => {
    const el = ref.current;
    if (el) paint(el, shownRef.current, false);
  }, []);

  // text 变化：拆位重画 → reflow → 挂 is-animating 重放入场
  useEffect(() => {
    const el = ref.current;
    const str = String(text);
    if (!el || str === shownRef.current) return;
    shownRef.current = str;
    paint(el, str, true);
  }, [text]);

  // 数字节点**完全交给 JS**：React 只输出一个空壳 span。
  // 如果这里既渲染 children 又在 effect 里 replaceChildren，两边会同时改这棵子树 ——
  // React 的 vdom 还留着旧 children，下一次重渲染就会去 patch 已经被抹掉的节点，
  // 结果是数字错乱甚至整棵组件抛错。TextSwap 早就是按这个约定写的，这里照抄。
  return <span ref={ref} className={className ? `t-digit-group ${className}` : 't-digit-group'} style={style} />;
}

/**
 * 15 Shimmer text — 「读取中…」这类占位文案的高亮扫过，纯 CSS。
 * 文案同时写进 data-text（::before 靠 attr() 复制同一串字形），
 * 所以 children 变化时两者必须一起更新。
 */
export function Shimmer({
  text,
  className,
  style,
}: {
  text: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span className={className ? `t-shimmer ${className}` : 't-shimmer'} data-text={text} style={style}>
      {text}
    </span>
  );
}

/**
 * 03 Notification badge — 挂在触发器上的小角标，斜向滑入 + 弹入。
 * `count` 为 0 时收起；非 0 时弹入。触发器本身不参与动画。
 */
export function CountBadge({
  count,
  max = 99,
  className,
  style,
}: {
  count: number;
  max?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span className={className ? `t-badge ${className}` : 't-badge'} data-open={count > 0} aria-hidden="true" style={style}>
      <span className="t-badge-dot">{count > max ? `${max}+` : count}</span>
    </span>
  );
}

/**
 * 03 Notification badge 的圆点形态：有未读时从触发器边缘滑入并把圆点弹开，
 * 读完后缩回。与 CountBadge 共用 .t-badge / .t-badge-dot，只是不显示数字。
 *
 * 角标要**常驻 DOM** 才播得出关闭那一下；`data-testid` 只在亮着时挂，
 * 这样 e2e 仍可以按「有没有这个 testid」判断未读状态，而视觉上已经能缩回。
 */
export function DotBadge({
  open,
  label,
  testId,
  className,
}: {
  open: boolean;
  label: string;
  testId?: string;
  className?: string;
}) {
  return (
    <span
      className={className ? `t-badge ${className}` : 't-badge'}
      data-open={open}
      role={open ? 'img' : undefined}
      aria-label={open ? label : undefined}
      aria-hidden={open ? undefined : true}
      data-testid={open ? testId : undefined}
    >
      <span className="t-badge-dot" />
    </span>
  );
}

/**
 * 21 Accordion expand — 可折叠正文。
 *
 * `t-acc-panel` 是 0fr → 1fr 的 grid 轨道，`t-acc-panel-inner` 负责裁切；
 * data-open 挂在轨道自己的 t-acc 上，所以 JS 只翻一个属性，不量高。
 *
 * 为什么正文**不能**条件渲染：轨道要能从 0fr 插值到 1fr，两层结构必须
 * 一直在 DOM 里；`{open && …}` 会让展开变成「凭空出现」，收起的动画
 * 也就无从谈起。
 *
 * `innerClassName` 挂在内层（正文自己的 max-height / overflow 滚动上限
 * 写在这里）—— padding 与滚动上限都**不能**落在 0fr 轨道上，否则收不干净。
 *
 * `innerRef` 给那些要**操纵滚动位置**的正文用（思考链要随流式续写滚到底部，
 * 见 ReasoningChain）。为什么不能靠事件委托：滚动容器就是内层这个元素本身，
 * 组件外拿不到它。事件在 t-acc 轨道上收是收不到 scroll 的 —— 滚动不冒泡。
 */
export function Collapse({
  open,
  id,
  innerClassName,
  innerRef,
  children,
}: {
  open: boolean;
  /** 给 aria-controls 用的 id */
  id?: string;
  /** 正文自己的类名（max-height / overflow 等） */
  innerClassName?: string;
  /** 正文滚动容器的 ref（要滚到底部 / 监听 scroll 时用） */
  innerRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  return (
    <div id={id} className="t-acc t-acc-panel" data-open={open ? 'true' : 'false'} aria-hidden={!open} inert={!open}>
      <div
        ref={innerRef}
        className={innerClassName ? `t-acc-panel-inner ${innerClassName}` : 't-acc-panel-inner'}
      >
        {children}
      </div>
    </div>
  );
}

/** 原生按钮保持 Enter / Space 操作；收起正文留在 DOM 中，但不可聚焦或朗读。 */
export function MotionDisclosure({
  title,
  open,
  onOpenChange,
  className,
  triggerClassName,
  children,
}: {
  title: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  triggerClassName?: string;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const expanded = open ?? localOpen;
  const panelId = useId();
  return (
    <div className={className ? `t-acc ${className}` : 't-acc'} data-open={expanded ? 'true' : 'false'}>
      <button
        type="button"
        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm bg-transparent text-left focus-visible:outline-2 focus-visible:outline-focus ${triggerClassName ?? ''}`}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => {
          if (open === undefined) setLocalOpen(!expanded);
          onOpenChange?.(!expanded);
        }}
      >
        {title}
        <Sym name="keyboard_arrow_down" className="t-acc-chevron shrink-0" />
      </button>
      <Collapse open={expanded} id={panelId}>{children}</Collapse>
    </div>
  );
}
