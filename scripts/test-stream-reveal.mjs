import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phraseRelease, revealRate, revealTarget, STREAM_REVEAL } from '../apps/web/src/utils/streamReveal.ts';

test('流式目标速率：积压大时温和提速，无积压时回落到基准下限', () => {
  // 无积压：不小于 0.4 × speed
  assert.equal(revealTarget(0, true), 0.4 * STREAM_REVEAL.speed);
  // 44 字积压 ≈ 0.4s 的量：追平目标 110 字/s
  assert.equal(revealTarget(44, true), 110);
  // 大块 220 字到达：target 抬到 550 字/s，一帧内不全上屏
  assert.equal(revealTarget(220, true), 550);
});

test('速率平滑：rate 向 target 指数靠拢，dt 过大时不越过', () => {
  assert.ok(Math.abs(revealRate(110, 550, 0.2) - 550) < 1e-9);
  const half = revealRate(110, 550, 0.1);
  assert.ok(half > 110 && half < 550);
  // dt 极小近似线性
  assert.ok(Math.abs(revealRate(100, 200, 0.001) - (100 + 100 * 0.005)) < 1e-9);
});

test('短语释放：只截在「已显示进度内最后一个分隔符」处', () => {
  // 第一个分隔符未到：不放
  assert.equal(phraseRelease('矩阵的秩刻画线性相关', 10), 0);
  // 「：」在第 7 个码点：整体放出第一个短语
  assert.equal(phraseRelease('矩阵的秩刻画：线性相关', 12), 7);
  // 进度未覆盖第二个短语：仍只放第一个
  assert.equal(phraseRelease('矩阵的秩刻画：线性相关', 10), 7);
  // 覆盖到第二个分隔符「，」后：放出两个短语
  assert.equal(phraseRelease('矩阵的秩刻画：线性相关，直观上它回答独立方向。', 24), 23);
});

test('短语释放：半角与 CJK 分隔符、换行都断句；未句尾的尾巴不释放', () => {
  assert.equal(phraseRelease('rank(A) equals 3.14, right?', 18), 17); // '3.' 处断
  assert.equal(phraseRelease('你好，世界。', 2), 0);
  assert.equal(phraseRelease('你好，世界。', 3), 3);
  assert.equal(phraseRelease('第一行\n第二行', 5), 4); // 换行断句
  // 码点计数：emoji 不截在代理对中间
  assert.equal(phraseRelease('矩阵👍，继续', 3), 0);
  assert.equal(phraseRelease('矩阵👍，继续', 4), 4);
});
