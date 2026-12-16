/**
 * 与压缩器对账（43）契约：tests/compaction-reconcile.test.mjs
 *
 * 口径：本轮命中宿主压缩事件（compactionThisTurn=true）且签名变化 → 压缩器导致；
 * 其余签名变化 → 本插件施加；旧记录无该字段 → 无法归因（不冒充任何一方）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { attributeInvalidations } from '../src/compaction-reconcile.ts'

const join = (names) => names.sort().join('\u0000')

test('无变化 → 三类全 0', () => {
  const result = attributeInvalidations([join(['a']), join(['a']), join(['a'])], [false, false, false])
  assert.deepEqual(result, { compaction: 0, plugin: 0, unattributed: 0 })
})

test('压缩器同轮签名变化 → compaction 桶', () => {
  const result = attributeInvalidations(
    [join(['a']), join(['b'])],
    [false, true],
  )
  assert.equal(result.compaction, 1)
  assert.equal(result.plugin, 0)
})

test('无压缩事件的签名变化 → plugin 桶', () => {
  const result = attributeInvalidations(
    [join(['a']), join(['b'])],
    [false, false],
  )
  assert.equal(result.plugin, 1)
  assert.equal(result.compaction, 0)
})

test('旧记录无 flags → unattributed（不冒充任何一方）', () => {
  const result = attributeInvalidations([join(['a']), join(['b'])], undefined)
  assert.equal(result.unattributed, 1)
  assert.equal(result.plugin, 0)
  assert.equal(result.compaction, 0)
})

test('混合序列：两类各自累计', () => {
  const result = attributeInvalidations(
    [join(['a']), join(['a']), join(['b']), join(['c']), join(['c'])],
    [false, false, true, false, false],
  )
  // 变化点：index2（b，压缩器）、index3（c，本插件）
  assert.equal(result.compaction, 1)
  assert.equal(result.plugin, 1)
  assert.equal(result.unattributed, 0)
})

test('确定性：同输入同输出', () => {
  const signatures = [join(['a']), join(['b']), join(['b'])]
  const flags = [false, true, false]
  assert.deepEqual(attributeInvalidations(signatures, flags), attributeInvalidations(signatures, flags))
})
