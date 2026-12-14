import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revealRate, revealTarget, softEdgeStyle, softEdgeWindow, STREAM_REVEAL } from '../apps/web/src/utils/streamReveal.ts';

test('流式目标速率：积压大时温和提速，无积压时回落到基准下限', () => {
  // 无积压：不小于 0.4 × speed
  assert.equal(revealTarget(0, true), 0.4 * STREAM_REVEAL.speed);
  // 44 字积压 ≈ 0.4s 的量：追平目标 110 字/s
  assert.equal(revealTarget(44, true), 110);
  // 大块 220 字到达：target 抬到 550 字/s，一帧内不全上屏
  assert.equal(revealTarget(220, true), 550);
});

test('收尾目标：剩余积压在约 0.3s 内放完', () => {
  assert.equal(revealTarget(33, false), 110);
  assert.equal(revealTarget(300, false), 1000);
});

test('速率平滑：rate 向 target 指数靠拢，dt 过大时不越过', () => {
  assert.ok(Math.abs(revealRate(110, 550, 0.2) - 550) < 1e-9);
  const half = revealRate(110, 550, 0.1);
  assert.ok(half > 110 && half < 550);
  // dt 极小近似线性
  assert.ok(Math.abs(revealRate(100, 200, 0.001) - (100 + 100 * 0.005)) < 1e-9);
});

test('Soft edge：前沿字母近乎透明，距前沿 18 字达到全不透明', () => {
  const front = softEdgeStyle(0);
  assert.equal(front.opacity, 0);
  assert.equal(front.mix, 0.85);
  // 前沿处 hue = 300 + 140 × 0.5 = 370（珊瑚）
  assert.equal(front.hue, 370);
  assert.equal(softEdgeStyle(18).opacity, 1);
  assert.ok(softEdgeStyle(18).opacity === 1 && softEdgeStyle(30).opacity === 1);
});

test('染色随距离衰减，越过窗口后归零（可按裸文本渲染）', () => {
  const window = softEdgeWindow();
  assert.ok(softEdgeStyle(window).mix < 1e-9);
  assert.ok(softEdgeStyle(20).mix < softEdgeStyle(5).mix);
  // 色相从珊瑚（370）随距离滑向蓝（230）
  assert.equal(softEdgeStyle(window).hue, 300 + 140 * (0.5 - 1));
});
