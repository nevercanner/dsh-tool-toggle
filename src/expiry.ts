/**
 * 调用级临时令牌（`cleanup.expiry.mode: 'call'`）—— 纯函数，无 ctx 依赖。
 *
 * 语义：一个工具「正在被用」由 **callId 生命周期**表达，而不是由轮次表达：
 *   · `tool/call` 入队（callId → {name, turn}），同一 callId 只入一次；
 *   · `tool/result` 出队：首次 seq 记 `resultSeq`（结果真实到达时刻）；
 *     折叠重写（同一 callId 的第二份 result）记 `rewriteSeq`，**不重置 resultSeq**
 *     —— 重写不是新结果，不能让它延长驻留；
 *   · 下一轮请求组装前 `evaluateExpiry()` 从 pending 队列**重算** deny 集合 ——
 *     结果回了就不在 pending 里，自然不再禁止；结果迟迟不回且超出稳定窗口才禁止。
 *
 * 与 forceDenied 的边界（本轮最小可用，绝不合并成一个函数）：
 *   · forceDenied —— 轮级：`runCleanup` 每轮算一次（打分决定卸谁）；
 *   · expiryDenied —— 请求级：`evaluateExpiry` 每次请求组装前算一次，只认 callId；
 *   两者分开持有，`compile()` 的 deny 取并集。
 *
 * 「连续 K 轮在用保持稳定」：usage 里 lastUsedTurn 落在最近 stableTurns 轮内的工具
 * 不因一次未回结果被临时禁止 —— 它在被持续使用，deny 它只会打断工作流。
 */

/** 一条入队未出队的调用（callId 生命周期的载体） */
export type ExpiryEntry = {
  callId: string
  name: string
  turn: number
  /** 首次 result 的 seq（结果真实到达时刻） */
  resultSeq?: number
  /** 折叠重写的二次 result 的 seq（同一结果的裁剪版，不是新结果） */
  rewriteSeq?: number
}

/** 每个 agent 一份的调用级令牌状态（pending/seen 只增，deny 每次重算） */
export type ExpiryState = {
  /** callId → 入队未出队（同一 callId 只入一次，重复入队是 no-op） */
  pending: Map<string, ExpiryEntry>
  /** 已出队过的 callId → 完成的条目：重写判定 + resultSeq/rewriteSeq 留痕 */
  done: Map<string, ExpiryEntry>
}

export type ExpiryOptions = {
  mode: string
  stableTurns: number
}

/** usage 画像的最小读取形状（与 history.ts 的 ToolUsage 对齐） */
export type ExpiryUsage = Record<string, { lastUsedTurn?: number; count: number }>

export function createExpiryState(): ExpiryState {
  return { pending: new Map<string, ExpiryEntry>(), done: new Map<string, ExpiryEntry>() }
}

/**
 * `tool/call` 入队。同一 callId 重复入队是 no-op —— 同一轮内连续调用同一工具
 * 不重复启停（deny 集合每次重算，本函数不碰任何开关状态）。
 * 没有 callId 的调用无法与 result 配对：只记画像不入队（与 history.ts 同口径）。
 */
export function expiryEnqueue(state: ExpiryState, entry: { callId?: string; name?: string; turn?: number }): void {
  const callId = String(entry?.callId ?? '')
  const name = String(entry?.name ?? '')
  if (callId === '' || name === '') return
  if (state.pending.has(callId) || state.done.has(callId)) return
  state.pending.set(callId, {
    callId,
    name,
    turn: Number(entry?.turn) > 0 ? Number(entry.turn) : 0,
  })
}

/**
 * `tool/result` 出队。**首次 vs 重写由是否已在 done 判定**：
 *   · pending 里还有 → 首次到达：出队、记 `resultSeq`、移进 done；
 *   · 已在 done 里 → 折叠重写：只更新 `rewriteSeq`，resultSeq 保持首次值；
 *   · 两者都不在 → 孤儿 result（fork 跨会话）：忽略，不抛。
 */
export function expiryDequeue(state: ExpiryState, callId: string, seq: number): void {
  const key = String(callId ?? '')
  const seqNum = Number(seq) || 0
  const outstanding = state.pending.get(key)
  if (outstanding) {
    state.pending.delete(key)
    outstanding.resultSeq = outstanding.resultSeq === undefined ? seqNum : outstanding.resultSeq
    state.done.set(key, outstanding)
    return
  }
  const previous = state.done.get(key)
  if (previous) {
    previous.rewriteSeq = previous.rewriteSeq === undefined ? seqNum : previous.rewriteSeq
  }
}

/**
 * 请求组装前重算 deny 集合（每次全量重算，不累积开关状态）：
 *   · 轮次不可知（turn/callTurn 缺失）→ 不判，宁可漏禁止也不误禁止；
 *   · `turn - callTurn < stableTurns` → 仍在驻留窗口，不禁止；
 *   · 最近 stableTurns 轮内仍在用（usage.lastUsedTurn）→ 稳定，不禁止；
 *   · 其余（结果迟迟不回且超出窗口）→ 临时禁止。
 *
 * @returns 排序后的工具名数组（当前应被 expiryDenied 的全集）
 */
export function evaluateExpiry(
  state: ExpiryState,
  input: { turn: number; stableTurns?: number; usage?: ExpiryUsage; pendingRetentionTurns?: number },
): string[] {
  const turn = Number(input?.turn) > 0 ? Number(input.turn) : 0
  const stableTurns = Math.max(0, Number(input?.stableTurns ?? 2))
  // 驻留窗口外的未回调用直接出队（记进 done 留痕）：不回收的话「结果永不返回」
  // 会让 pending 记录永生，工具永久满足 deny 条件被永久锁死（fail-open 的反例）。
  // 纯函数默认 0（deny 到结果回来为止，旧语义）；调用方（index.ts）通过
  // pendingRetentionTurns 传 cleanup.pendingExpiryTurns 配置「驻留期外自动回收」。
  const retention = Math.max(0, Number(input?.pendingRetentionTurns ?? 2))
  const usage = input?.usage ?? {}
  const denied = new Set<string>()
  for (const [key, entry] of state.pending) {
    if (!entry?.name) continue
    const callTurn = Number(entry.turn) > 0 ? Number(entry.turn) : 0
    if (turn <= 0 || callTurn <= 0) continue
    if (turn - callTurn >= stableTurns + retention) {
      state.pending.delete(key)
      state.done.set(key, { ...entry, resultSeq: entry.resultSeq })
      continue
    }
    if (turn - callTurn < stableTurns) continue
    const lastUsed = Number(usage[entry.name]?.lastUsedTurn)
    if (Number.isFinite(lastUsed) && lastUsed > 0 && turn - lastUsed < stableTurns) continue
    denied.add(entry.name)
  }
  return [...denied].sort()
}
