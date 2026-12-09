#!/usr/bin/env node
/**
 * expiry.mode:'call' 的契约测试（阶段四：调用级临时令牌）。
 *
 * 为什么单独一个文件：这块是「请求级」的 deny，与轮级 forceDenied 分开持有、
 * 分开触发 —— 断言必须能直接对着纯函数写，而不是靠装配后的整链去碰。
 *
 * 编号口径（与 history.ts / real-session-baseline 同源，不重编号）：
 * `tool/call.turn` 与 `agent/pre-step` 的 `payload.turn` 是同一套宿主编号；
 * fork 会话从父会话的 37 起也照原样用。
 */
import { createExpiryState, evaluateExpiry, expiryDequeue, expiryEnqueue } from '../lib/expiry.js'

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── E1：同一 turn 内连续调用同一工具 → 不重复启停 ─────────────────────
{
  const state = createExpiryState()
  expiryEnqueue(state, { callId: 'c1', name: 'read', turn: 5 })
  expiryEnqueue(state, { callId: 'c1', name: 'read', turn: 5 }) // 同一 callId 重复入队
  expiryEnqueue(state, { callId: 'c2', name: 'read', turn: 5 }) // 同轮同工具不同 callId
  check('E1a 同一 callId 重复入队是 no-op', state.pending.size === 2, `pending=${state.pending.size}`)
  const denied = evaluateExpiry(state, { turn: 5, stableTurns: 2 })
  check('E1b 驻留窗口内不禁止（turn - callTurn < stableTurns）', denied.length === 0, `denied=${denied.join(',')}`)
  // 连续调用不「启停」：deny 集合每次重算，同轮第二次调用不会让 read 进出 deny
  const denied2 = evaluateExpiry(state, { turn: 6, stableTurns: 2 })
  check('E1c 下一轮仍在窗口（age=1 < 2）', denied2.length === 0, `denied=${denied2.join(',')}`)
}

// ── E2：连续 K 轮在用 → 稳定，不被临时禁止 ──────────────────────────
{
  const state = createExpiryState()
  expiryEnqueue(state, { callId: 'c1', name: 'grep', turn: 10 })
  // turn=11、12 都在用 grep（usage.lastUsedTurn 落在最近 stableTurns 轮内）
  const usage = { grep: { lastUsedTurn: 12, count: 4 } }
  const denied = evaluateExpiry(state, { turn: 12, stableTurns: 2, usage })
  check('E2a 最近 2 轮仍在用 → 稳定，不禁止', denied.length === 0, `denied=${denied.join(',')}`)
  const usage2 = { grep: { lastUsedTurn: 10, count: 4 } } // turn 13 - 10 = 3 ≥ 2：不在稳定窗口
  const denied2 = evaluateExpiry(state, { turn: 13, stableTurns: 2, usage: usage2 }) // age=3：deny 窗口内（< stable+retention=4）
  check('E2b 超出稳定窗口且结果未回 → 临时禁止', denied2.join(',') === 'grep', `denied=${denied2.join(',')}`)
  // 结果回来了：出队后 pending 空 → 不再禁止（不管 usage）
  expiryDequeue(state, 'c1', 400)
  const denied3 = evaluateExpiry(state, { turn: 13, stableTurns: 2, usage: usage2 })
  check('E2c 结果到达出队后不再禁止', denied3.length === 0, `denied=${denied3.join(',')}`)
}

// ── E3：callId 生命周期：resultSeq 首次 / rewriteSeq 二次 ───────────
{
  const state = createExpiryState()
  expiryEnqueue(state, { callId: 'call_a', name: 'read', turn: 1 })
  expiryDequeue(state, 'call_a', 84) // 首次 result
  expiryDequeue(state, 'call_a', 412) // 折叠重写（同一 callId 第二份）
  const entry = state.done.get('call_a')
  check('E3a resultSeq 记首次 seq', entry?.resultSeq === 84, `resultSeq=${entry?.resultSeq}`)
  check('E3b rewriteSeq 记二次 seq', entry?.rewriteSeq === 412, `rewriteSeq=${entry?.rewriteSeq}`)
  check('E3c 重写不重置 resultSeq', entry?.resultSeq === 84, `resultSeq=${entry?.resultSeq}`)
  check('E3d 出队后不在 pending（deny 不再含它）', state.pending.has('call_a') === false)
  // 孤儿 result：callId 从没入过队 → 忽略，不抛
  let threw = false
  try { expiryDequeue(state, 'orphan_call', 999) } catch { threw = true }
  check('E3e 孤儿 result 忽略不抛', threw === false && state.done.has('orphan_call') === false)
}

// ── E4：轮次不可知 → 不判（宁可漏禁止也不误禁止）────────────────────
{
  const state = createExpiryState()
  expiryEnqueue(state, { callId: 'c1', name: 'read', turn: 0 }) // call.turn 缺失
  expiryEnqueue(state, { callId: 'c2', name: 'pwsh', turn: 3 })
  const denied = evaluateExpiry(state, { turn: 0, stableTurns: 2 })
  check('E4a turn 或 callTurn 缺失 → 不禁止', denied.length === 0, `denied=${denied.join(',')}`)
}

// ── E5：compile 语义 —— deny 是「全集重算」，不累积开关状态 ───────────
{
  const state = createExpiryState()
  expiryEnqueue(state, { callId: 'c1', name: 'read', turn: 1 })
  expiryEnqueue(state, { callId: 'c2', name: 'grep', turn: 1 })
  let denied = evaluateExpiry(state, { turn: 3, stableTurns: 2, usage: {} }) // age=2：deny 窗口内
  check('E5a 超窗且未回 → 两个都禁', denied.join(',') === 'grep,read', `denied=${denied.join(',')}`)
  expiryDequeue(state, 'c1', 90) // read 结果到达
  denied = evaluateExpiry(state, { turn: 3, stableTurns: 2, usage: {} })
  check('E5b read 出队后只剩 grep（重算，不是摘一个）', denied.join(',') === 'grep', `denied=${denied.join(',')}`)

  // E5c 驻留期外回收：配置 pendingRetentionTurns 后，超龄未回调用不再永久 deny，
  // 出队记 done、工具恢复可用（否则「结果永不返回」会把工具永久锁死）。
  const state2 = createExpiryState()
  expiryEnqueue(state2, { callId: 'k1', name: 'read', turn: 1 })
  let denied2 = evaluateExpiry(state2, { turn: 5, stableTurns: 2, usage: {}, pendingRetentionTurns: 2 }) // age=4 = stable+retention → 回收
  check('E5c 驻留期外未回调用被回收（不再 deny）', denied2.length === 0 && state2.pending.size === 0 && state2.done.has('k1'), `denied=${denied2.join(',')} pending=${state2.pending.size}`)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
