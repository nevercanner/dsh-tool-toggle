/**
 * 瞬态来源在线校验（38）契约：tests/transient-source.test.mjs
 *
 * 口径：来源前缀批接入后整体消失（seen 阈值）→ 判瞬态；下一批同来源接入直接 dropped。
 * 来源前缀提取同 sourcePrior（mcp__server__ / skill__dev-tools__ / agent_teams__…）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { markSourcesRemoved, transientDrops } from '../lib/transient-source.js'

test('markSourcesRemoved：同来源多工具同轮只计一次', () => {
  const transient = new Map()
  markSourcesRemoved(['mcp__srv_a__tool_one', 'mcp__srv_a__tool_two', 'mcp__srv_b__tool_three'], transient)
  assert.equal(transient.get('mcp__srv_a__'), 1)
  assert.equal(transient.get('mcp__srv_b__'), 1)
})

test('markSourcesRemoved：跨轮累计，达阈值判瞬态', () => {
  const transient = new Map()
  markSourcesRemoved(['mcp__srv_a__tool_one'], transient)
  assert.equal(transient.get('mcp__srv_a__'), 1)
  markSourcesRemoved(['mcp__srv_a__tool_one'], transient)
  assert.equal(transient.get('mcp__srv_a__'), 2)
})

test('transientDrops：阈值未达 → 不 drop', () => {
  const transient = new Map([['mcp__srv_a__', 1]])
  const result = transientDrops(['mcp__srv_a__tool_one'], transient, 2)
  assert.deepEqual(result.dropped, [])
})

test('transientDrops：达阈值 → 同来源全部 drop，reason=transient-source:前缀', () => {
  const transient = new Map([['mcp__srv_a__', 2]])
  const result = transientDrops(['mcp__srv_a__tool_one', 'mcp__srv_a__tool_two'], transient, 2)
  assert.deepEqual(result.dropped.sort(), ['mcp__srv_a__tool_one', 'mcp__srv_a__tool_two'])
  assert.equal(result.reasons['mcp__srv_a__tool_one'], 'transient-source:mcp__srv_a__')
})

test('transientDrops：无来源前缀的工具不受影响', () => {
  const transient = new Map([['ops_', 2]])
  const result = transientDrops(['plain_tool'], transient, 2)
  assert.deepEqual(result.dropped, [])
})

test('transientDrops：确定性 —— 同输入同输出', () => {
  const transient = new Map([['skill__dev-tools__', 2]])
  const first = transientDrops(['skill__dev-tools__alpha', 'skill__dev-tools__beta'], transient, 2)
  const second = transientDrops(['skill__dev-tools__alpha', 'skill__dev-tools__beta'], transient, 2)
  assert.deepEqual(first, second)
})
