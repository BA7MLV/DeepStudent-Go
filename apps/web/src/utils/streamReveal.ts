/**
 * 流式文本的匀速释放与 Soft edge 前沿（30 Streaming text 的 JS 半边）。
 *
 * 为什么放在 utils：节流与着色都是纯计算，组件只负责挂 RAF 与拆 span；
 * 这里每个函数都能被 node:test 直接测到。
 */

/**
 * 释放节流的默认值（来自可工作的 demo，写死为常量；调参面板已确认不需要）。
 *
 * - `speed` 基准速度：110 字符/秒，约等于朗读节奏；
 * - `catchUp` 积压容忍：落后约 0.4s —— 大块到达时 target 会自动抬到 backlog/0.4s，
 *   文字「温和地提速」而不是一帧全上屏；
 * - `tail` 收尾：流结束后剩余积压在约 0.3s 内放完；
 * - `smoothing` 速率平滑：rate 每秒向 target 靠 5 次（时间常数 200ms）。
 */
export const STREAM_REVEAL = {
  speed: 110,
  floorFactor: 0.4,
  catchUp: 0.4,
  tail: 0.3,
  smoothing: 5,
} as const;

/** 当前帧的目标速率（字符/秒）。流式中取「基准下限」与「积压追平」的较大者。 */
export function revealTarget(backlog: number, streaming: boolean): number {
  const { speed, floorFactor, catchUp, tail } = STREAM_REVEAL;
  return streaming
    ? Math.max(floorFactor * speed, backlog / catchUp)
    : Math.max(backlog / tail, floorFactor * speed);
}

/** 速率向 target 指数靠拢：rate += (target - rate) × min(1, dt × 5)。 */
export function revealRate(rate: number, target: number, dt: number): number {
  return rate + (target - rate) * Math.min(1, dt * STREAM_REVEAL.smoothing);
}

/**
 * Soft edge 的默认值：前沿后方 `edge` 个字母内由透明淡入，
 * 染色范围是它的 2.4 倍 —— 越过 edge 后字母已完全不透明，但珊瑚→紫→蓝的
 * 色相还要再退一阵才归位于正文色。
 */
export const SOFT_EDGE = {
  edge: 18,
  tint: 0.85,
  hueRange: 140,
} as const;

/** 距前沿 `distance` 个字母处的样式参数（均为纯位置函数，重渲染天然幂等）。 */
export function softEdgeStyle(distance: number): { opacity: number; hue: number; mix: number } {
  const { edge, tint, hueRange } = SOFT_EDGE;
  const d = Math.max(0, distance);
  const u = Math.min(1, d / (2.4 * edge));
  const hue = 300 + hueRange * (0.5 - u);
  return {
    opacity: Math.min(1, d / edge),
    hue,
    mix: tint * (1 - u * u),
  };
}

/** 染色超过该距离后 mix 归零，字母可以按普通文本渲染。 */
export function softEdgeWindow(): number {
  return 2.4 * SOFT_EDGE.edge;
}
