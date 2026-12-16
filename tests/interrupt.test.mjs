/**
 * 会话中断信号（39）契约：tests/interrupt.test.mjs
 *
 * 口径：断连/截断/kill 的会话不会发 result —— inflight 条目驻留到会话结束。
 * 宿主暴露中断事件时清空 pending/denied 队列（applyTo 由调用方随后重跑，
 * allow 保持最后一次成功施加的状态 —— fail-open）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { clearInflightOnInterrupt } from '../lib/interrupt.js'

test('clearInflightOnInterrupt：返回清掉的条目数（pending + denied）', () => {
  const queue = { pending: new Map([['tool_a', 1], ['tool_b', 2]]), denied: new Set(['tool_c']) }
  assert.equal(clearInflightOnInterrupt(queue), 3)
})

test('clearInflightOnInterrupt：空队列 → 0', () => {
  assert.equal(clearInflightOnInterrupt({ pending: new Map(), denied: new Set() }), 0)
})

test('clearInflightOnInterrupt：纯函数 —— 不改入参（清空动作由调用方执行）', () => {
  const queue = { pending: new Map([['tool_a', 1]]), denied: new Set(['tool_c']) }
  clearInflightOnInterrupt(queue)
  assert.equal(queue.pending.size, 1)
  assert.equal(queue.denied.size, 1)
})
