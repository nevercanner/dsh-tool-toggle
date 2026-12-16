/**
 * 缓存命中率分叉（33）契约：tests/cache-aware.test.mjs
 *
 * 口径：命中率 = 最近 windowTurns 条 allow 签名里相邻不变的占比。
 * fail-open：数据不足（<2 条）返回 undefined → 调用方走稳定模式。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { computeCacheHitRate, resolveTrimMode } from '../src/cache-aware.ts'

test('命中率：全不变 → 1.0', () => {
  assert.equal(computeCacheHitRate(['a', 'a', 'a', 'a'], 10), 1.0)
})

test('命中率：全变 → 0.0', () => {
  assert.equal(computeCacheHitRate(['a', 'b', 'c', 'd'], 10), 0.0)
})

test('命中率：部分命中（4 条里 1 次相邻不变）', () => {
  assert.equal(computeCacheHitRate(['a', 'b', 'b', 'c'], 10), 1 / 3)
})

test('命中率：只统计窗口尾部（window=2 时前两条不进分母）', () => {
  assert.equal(computeCacheHitRate(['x', 'y', 'y', 'y'], 2), 1.0)
})

test('命中率：数据不足（<2 条）→ undefined（fail-open 走稳定模式）', () => {
  assert.equal(computeCacheHitRate([], 10), undefined)
  assert.equal(computeCacheHitRate(['a'], 10), undefined)
  assert.equal(computeCacheHitRate(undefined, 10), undefined)
})

test('resolveTrimMode：默认关闭 → 恒稳定，阈值原样', () => {
  const mode = resolveTrimMode(undefined, 0.0, 0.5)
  assert.equal(mode.mode, 'stable')
  assert.equal(mode.dropThreshold, 0.5)
})

test('resolveTrimMode：开启但命中率高 → 稳定', () => {
  const mode = resolveTrimMode({ enabled: true, minHitRate: 0.5 }, 0.8, 0.5)
  assert.equal(mode.mode, 'stable')
  assert.equal(mode.dropThreshold, 0.5)
})

test('resolveTrimMode：开启且命中率低于阈值 → 激进（aggressiveThreshold）', () => {
  const mode = resolveTrimMode({ enabled: true, minHitRate: 0.5, aggressiveThreshold: 0.35 }, 0.2, 0.5)
  assert.equal(mode.mode, 'aggressive')
  assert.equal(mode.dropThreshold, 0.35)
  assert.equal(mode.hitRate, 0.2)
})

test('resolveTrimMode：数据不足（undefined）→ 稳定（fail-open）', () => {
  const mode = resolveTrimMode({ enabled: true, minHitRate: 0.5 }, undefined, 0.5)
  assert.equal(mode.mode, 'stable')
  assert.equal(mode.dropThreshold, 0.5)
  assert.equal(mode.reason, 'insufficient-data')
})

test('resolveTrimMode：reason 三态区分（观测补强，零行为变化）', () => {
  assert.equal(resolveTrimMode(undefined, 0.0, 0.5).reason, 'stable')
  assert.equal(resolveTrimMode({ enabled: true, minHitRate: 0.5 }, 0.8, 0.5).reason, 'stable')
  assert.equal(resolveTrimMode({ enabled: true, minHitRate: 0.5 }, undefined, 0.5).reason, 'insufficient-data')
  assert.equal(resolveTrimMode({ enabled: true, minHitRate: 0.5 }, 0.2, 0.5).reason, 'below-threshold')
})

test('确定性：同输入同输出', () => {
  const signatures = ['a\u0000b', 'a\u0000b', 'a\u0000c', 'a\u0000c']
  const first = computeCacheHitRate(signatures, 10)
  const second = computeCacheHitRate(signatures, 10)
  assert.equal(first, second)
  assert.equal(first, 2 / 3)
})
