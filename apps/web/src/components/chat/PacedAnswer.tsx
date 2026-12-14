import { useEffect, useRef, useState, type ReactNode } from 'react';
import { revealRate, revealTarget, STREAM_REVEAL } from '../../utils/streamReveal';
import { prefersReducedMotion } from '../../utils/motion';

/**
 * 把「chunk 到达节奏」换成「屏幕匀速释放」的缓冲层（30 Streaming text 的节拍半边）。
 *
 * 上游（framePatch）已经保证一帧最多一次 setState，但一帧内到达多少仍上屏多少：
 * 网络抖一下文字就跳一下。这里把完整内容当缓冲，RAF 循环按自适应速率推进
 * 「已显示的码点数」，正文只拿前缀去渲染 —— 大块到达时 target 抬到积压/0.4s，
 * 文字温和提速；流结束后剩余在约 0.3s 内收尾。
 *
 * 为什么按码点而不是 UTF-16 下标计数：CJK 与 emoji 都是用户可见的「一个字」，
 * 截断在代理对中间会渲染出乱码。内容每帧整体替换（服务端给的是累计投影），
 * Array.from 每帧 O(n) 在数千字符量级下可忽略。
 *
 * 挂载即流式中且已有内容（虚拟列表滚回视口重挂载）时直接显示到当前末尾：
 * 真正的新消息挂载时内容为空，两者不需要区分。agent 换轮会整体替换 content，
 * 那种「不是向前生长」的变化在循环里识别出来，从头按节拍重放。
 */
export function PacedAnswer({ content, streaming, children }: {
  content: string;
  streaming: boolean;
  children: (paced: string) => ReactNode;
}) {
  const reduced = prefersReducedMotion();
  const buffer = useRef({ text: '', points: [] as string[] });
  if (buffer.current.text !== content) {
    buffer.current = { text: content, points: Array.from(content) };
  }
  const total = buffer.current.points.length;
  // shown 为已显示的码点数（浮点累计，渲染取整）；shownText 是它对应的原文，
  // 换轮检测靠它：新内容若不是「shownText 的延续」就归零重放
  const clock = useRef<{ shown: number; shownText: string; rate: number }>({ shown: streaming ? total : 0, shownText: '', rate: STREAM_REVEAL.speed });
  const [shown, setShown] = useState(() => (streaming ? total : Number.MAX_SAFE_INTEGER));

  useEffect(() => {
    if (reduced) return;
    if (!streaming && shown >= total) return; // 已收尾，静止
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const c = clock.current;
      const { text, points } = buffer.current;
      if (!text.startsWith(c.shownText)) {
        // 换轮：content 被整体替换，重置节拍从头放
        c.shown = 0;
        c.shownText = '';
        c.rate = STREAM_REVEAL.speed;
        setShown(0);
      }
      const backlog = points.length - c.shown;
      if (!streaming && backlog <= 0) {
        c.shownText = text;
        setShown(Number.MAX_SAFE_INTEGER);
        return;
      }
      const rate = revealRate(c.rate, revealTarget(Math.max(0, backlog), streaming), dt);
      c.rate = rate;
      c.shown = Math.min(points.length, c.shown + rate * dt);
      const floorShown = Math.floor(c.shown);
      c.shownText = points.slice(0, floorShown).join('');
      setShown(floorShown);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // shown 只用于「已收尾」的静止判断；循环每帧读 ref 里的最新内容，不随其重启
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streaming, reduced, total]);

  const paced = reduced || (!streaming && shown >= total)
    ? content
    : buffer.current.points.slice(0, Math.min(shown, total)).join('');
  return <>{children(paced)}</>;
}
