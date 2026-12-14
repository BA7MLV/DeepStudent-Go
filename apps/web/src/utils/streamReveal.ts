/**
 * 流式文本的匀速释放节拍（30 Streaming text 的 JS 半边）。
 *
 * 为什么放在 utils：节拍与短语边界都是纯计算，组件只负责挂 RAF 与拆 span；
 * 这里每个函数都能被 node:test 直接测到。
 */

/**
 * 释放节流的默认值（来自可工作的 demo，写死为常量）。
 *
 * - `speed` 基准速度：110 字符/秒，约等于朗读节奏；
 * - `catchUp` 积压容忍：落后约 0.4s —— 大块到达时 target 会自动抬到 backlog/0.4s，
 *   文字「温和地提速」而不是一帧全上屏；
 * - `tail` 收尾：流结束后剩余积压立即放完（Rise 按短语整体出现）；
 * - `smoothing` 速率平滑：rate 每秒向 target 靠 5 次（时间常数 200ms）。
 */
export const STREAM_REVEAL = {
  speed: 110,
  floorFactor: 0.4,
  catchUp: 0.4,
  smoothing: 5,
} as const;

/** 当前帧的目标速率（字符/秒）。流式中取「基准下限」与「积压追平」的较大者。 */
export function revealTarget(backlog: number, streaming: boolean): number {
  const { speed, floorFactor, catchUp } = STREAM_REVEAL;
  return streaming
    ? Math.max(floorFactor * speed, backlog / catchUp)
    : Math.max(backlog, floorFactor * speed);
}

/** 速率向 target 指数靠拢：rate += (target - rate) × min(1, dt × 5)。 */
export function revealRate(rate: number, target: number, dt: number): number {
  return rate + (target - rate) * Math.min(1, dt * STREAM_REVEAL.smoothing);
}

/** 短语的分隔符：半角 , . ; : ! ? 及其 CJK 形式；换行同样断开一个短语。 */
const PHRASE_BOUNDARY = /[,.;:!?，。；：！？\n]/;

/**
 * Rise 按短语：一个短语只在**完整到达**后才整体出现。释放的前缀永远截在
 * 「已显示进度内最后一个分隔符」处 —— 分隔符之后的半截短语继续留在缓冲里。
 * 返回可释放的码点数；一个分隔符都没到过时为 0（继续等）。
 */
export function phraseRelease(content: string, shownPoints: number): number {
  if (shownPoints <= 0) return 0;
  let release = 0;
  let count = 0;
  for (const ch of content) {
    if (count >= shownPoints) break;
    count++;
    if (PHRASE_BOUNDARY.test(ch)) release = count;
  }
  return release;
}
