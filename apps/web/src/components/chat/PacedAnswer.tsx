import { useEffect, useRef, useState, type ReactNode } from 'react';
import { phraseRelease, revealRate, revealTarget, STREAM_REVEAL } from '../../utils/streamReveal';
import { prefersReducedMotion } from '../../utils/motion';

/**
 * 把「chunk 到达节奏」换成「屏幕匀速释放」的缓冲层（30 Streaming text 的节拍半边）。
 *
 * 上游（framePatch）已经保证一帧最多一次 setState，但一帧内到达多少仍上屏多少：
 * 网络抖一下文字就跳一下。这里把完整内容当缓冲，RAF 循环按自适应速率推进
 * 「已显示的码点数」，正文只拿前缀去渲染 —— 大块到达时 target 抬到积压/0.4s，
 * 文字温和提速。
 *
 * Rise 按短语：释放的前缀永远截在短语分隔符处，半截短语留在缓冲里，
 * 所以每个上屏的短语都是完整的，Rise 动画每次播的都是一个成形短语。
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
  // shown 为已显示进度的码点数（浮点累计）；released 是截到短语边界后真正上屏的
  // 码点数，shownText 是它对应的原文，换轮检测靠它：新内容若不是「shownText 的
  // 延续」就归零重放
  const clock = useRef<{ shown: number; shownText: string; rate: number }>({ shown: streaming ? total : 0, shownText: '', rate: STREAM_REVEAL.speed });
  const releasedOf = (points: string[], shown: number) => points.slice(0, phraseRelease(points.join(''), Math.floor(shown))).join('');
  const [shown, setShown] = useState(() => (streaming ? total : Number.MAX_SAFE_INTEGER));

  useEffect(() => {
    // 流结束（streaming 翻假）时直接整体上屏：剩余量不超过一个短语，
    // 无需再跑收尾循环
    if (reduced || !streaming) return;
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
      if (backlog <= 0) {
        // 缓冲已追平：不推进也不 setState，安静等下一个 chunk
        raf = requestAnimationFrame(tick);
        return;
      }
      const rate = revealRate(c.rate, revealTarget(Math.max(0, backlog), streaming), dt);
      c.rate = rate;
      c.shown = Math.min(points.length, c.shown + rate * dt);
      c.shownText = releasedOf(points, c.shown);
      setShown(Math.floor(c.shown));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // total 每帧都在变；循环每帧读 ref 里的最新内容，effect 只随流式状态重启
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streaming, reduced]);

  const released = reduced || !streaming
    ? content
    : releasedOf(buffer.current.points, Math.min(shown, total));
  return <>{children(released)}</>;
}
