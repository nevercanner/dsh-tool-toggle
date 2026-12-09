/**
 * 会话事件流 → 清理判定要的数据（**纯函数**，同输入同输出，无 ctx 依赖）。
 *
 * 以前这些逻辑长在 `index.ts` 的闭包里：既读 `state.usage`、又改 `state.logCursor`、
 * 还在里面发 warn，导致「未回调用会不会泄漏」这种事只能靠装配后的整链测试去碰。
 * 抽出来的东西只有三样：
 *
 *  1. `pending` —— 已发出 `tool/call`、结果还没回的工具名（`planCleanup` 的 `inflight` 保护）；
 *  2. `chain` —— 本会话出现过调用的工具名（`planCleanup` 的 `chain` 保护，语义见下方 note）；
 *  3. `usage` —— 每工具调用次数 + 最后一次调用轮次（清理打分用，**原地更新**传入的 Map）。
 *
 * ## 为什么未回调用必须有驻留期（`pendingExpiryTurns`）
 *
 * 旧实现只维护 `opened: callId → name`：`tool/call` 进、`tool/result` 出。一旦某个结果
 * **永远不回**（回合被用户中断、agent 被 kill、落盘截断、宿主重放丢事件），那条记录就再也
 * 清不掉了 → 这个工具被 `inflight` 规则**永久** pin 住，此后每一轮 `cleanup` 都卸不掉它。
 *
 * 这是最难发现的一类泄漏：
 *  - 它不影响任何指标 —— 被 pin 住的工具每轮都算「在用」，死 schema 占比反而变小；
 *  - 它随会话线性增长 —— 中断几次就多几个不可卸载的工具；
 *  - 它在重启后消失 —— 状态只活在内存里，重开会话就复现不出来。
 *
 * 真实会话实测 `callsWithoutResult = 0`（`npm run tools:baseline`，692 个 callId 全部配对），
 * 所以本机没踩到；但 fork 会话、异常中断会话恰好最容易踩，而那些样本最难复现。
 *
 * ## 编号口径（与 `scripts/real-session-baseline.mjs` 同源，绝不重编号）
 *
 * - `tool/call.turn` 是宿主给的原始轮次，fork 会话从父会话的 37 起也照原样用；
 * - `options.turn` 就是 `agent/pre-step` 的 `payload.turn`，与上面**同一套编号**；
 * - 年龄 `age = options.turn - call.turn`；`state.turns`（插件自己数轮次）**不参与**判定 ——
 *   自增计数器与宿主编号一旦错位（fork 会话必然错位），驻留期就会整体偏移；
 * - `callsSample`（`npm run tools:baseline` 输出）里的 `turn` 是同一套编号，单测可以直接
 *   拿它构造 `payload.turn`，不需要换算 —— 断言里写死这一点，避免以后有人「顺手」加偏移。
 */

/** 一条会话事件（只用到 `type` / `seq` / `data`，其余字段原样忽略） */
export type LogEvent = { type?: string; seq?: number; data?: any }

/** 每工具的调用画像（写进 `state.usage` 的形状） */
export type ToolUsage = { lastUsedTurn?: number; count: number }

export type HistoryOptions = {
  /** 本轮轮次（`agent/pre-step` 的 `payload.turn`），与 `tool/call.turn` 同一套编号 */
  turn: number
  /** 未回调用的驻留期（轮，含发出轮）；0 = 永不回收（旧行为） */
  pendingExpiryTurns: number
  /** chain 窗口（轮）：只保留 turn - callTurn <= chainTurns 的调用；默认 1 = 上一轮 */
  chainTurns?: number
  /** 上次扫到的 seq（`state.logCursor`）；只有比它新的调用才累加 `usage` */
  cursor: number
  /** 调用画像，原地累加 */
  usage: Map<string, ToolUsage>
}

/** 一条超过驻留期仍没有结果的调用 */
export type ExpiredCall = { callId: string; name: string; turn: number; age: number }

export type History = {
  /** 在飞（未回、且仍在驻留期内）的工具名，去重排序 */
  pending: string[]
  /** 本会话出现过调用的工具名，排序 */
  chain: string[]
  /** 最后一条 user/message 的纯文本 */
  query: string
  /** 超过驻留期仍无结果的调用（已从 `pending` 剔除） */
  expired: ExpiredCall[]
  /** 扫完之后的新游标（取见过的最大 seq） */
  cursor: number
}

/** 从一条事件里抽纯文本（`user/message` 的 data 形状随宿主版本略有差异，都兜住） */
export function textOfEvent(data: any): string {
  const message = data?.message ?? data
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block: any) => (typeof block?.text === 'string' ? block.text : ''))
      .join('\n')
      .trim()
  }
  if (typeof message?.text === 'string') return message.text
  return ''
}

/** 从 `tool/result` 事件里取 callId（宿主不同版本的字段位置不一样） */
function callIdOfResult(data: any): string {
  // 与 index.ts 的 expiry 扫描同口径：message.toolCallId 优先（callId 挂在消息上），
  // data.callId 只是兜底；两边顺序不一致会让同一 result 一方判已回、另一方判在飞。
  return String(data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId ?? '')
}

/**
 * 扫一遍会话事件流，算出本次清理要的 pending / chain / query。
 *
 * 事件流是 append-only 的全量 `session.log`，所以这里按 O(n) 全扫（每轮一次，n 为事件数）；
 * 只有 `usage` 的累加是增量（`seq > cursor` 才算），避免重扫把 count 数翻倍。
 */
export function collectHistory(log: readonly LogEvent[], options: HistoryOptions): History {
  const turn = Number(options.turn) > 0 ? Number(options.turn) : 0
  const expiryTurns = Number(options.pendingExpiryTurns ?? 0)
  const startCursor = Number(options.cursor ?? 0)
  const usage = options.usage
  const opened = new Map<string, { name: string; turn: number }>()
  const chain = new Set<string>()
  const chainTurns = Math.max(0, Number(options.chainTurns ?? 1))
  let query = ''
  let cursor = startCursor

  for (const event of log) {
    const type = String(event?.type ?? '')
    const seq = Number(event?.seq ?? 0)
    if (Number.isFinite(seq) && seq > cursor) cursor = seq
    const data = event?.data ?? {}

    if (type === 'tool/call') {
      const name = String(data.name ?? '')
      const callId = String(data.callId ?? '')
      const callTurn = Number(data.turn ?? 0)
      // 没有 callId 的调用无法与 result 配对，塞进 opened 只会永远挂着 → 只记画像，不入队
      if (callId) opened.set(callId, { name, turn: callTurn })
      // chain：窗口内调用过的工具名（turn - callTurn <= chainTurns，默认 1 = 上一轮）。
      //
      // 宿主每轮只在第一个 step 跑一次清理，此刻本轮的 tool/call 还没发生，所以
      // 「同一轮内不拆断」物理上做不到 —— 能落地的最小语义是「上一轮用过的不拆断」。
      // 旧实现是全历史（callTurn > 0 即入链），用过的工具永久免死：pendingExpiryTurns
      // 过期后只是从 pending 换到 chain 名下继续 keep，过期等于没发生。
      // 默认 lookbackTurns 5 / dropThreshold 0.3 下非 core 工具 age <= 2.4 本来就被分数留下，
      // 所以 <=2 相对 <=1 只是冗余；取 1 才能让 chain 的贡献被独立观测。
      // turn <= 0（轮次未知）时退回全历史，宁可少删也不误删。
      if (name && callTurn > 0 && (turn <= 0 || turn - callTurn <= chainTurns)) chain.add(name)
      if (name && seq > startCursor) {
        const entry = usage.get(name) ?? { count: 0 }
        entry.count += 1
        if (callTurn > 0 && (entry.lastUsedTurn === undefined || callTurn > entry.lastUsedTurn)) {
          entry.lastUsedTurn = callTurn
        }
        usage.set(name, entry)
      }
    } else if (type === 'tool/result') {
      const callId = callIdOfResult(data)
      // 幂等 delete：上下文折叠（projection 重写）会把同一份结果再落一条 ——
      // seq 更晚、内容更短、同一 callId。这里只是再删一次已不存在的 key：
      // 不会把工具重新标成 inflight，也不会碰 usage（lastUsedTurn 只由 tool/call 更新），
      // 所以「结果被重写」既不会延长驻留期，也不会让调用次数翻倍。
      if (callId) opened.delete(callId)
    } else if (type === 'user/message') {
      const text = textOfEvent(data)
      if (text) query = text
    }
  }

  const pending: string[] = []
  const expired: ExpiredCall[] = []
  for (const [callId, entry] of opened) {
    if (!entry.name) continue
    // 轮次不可知（call.turn = 0 或 payload.turn 缺失）时**不能**判过期：
    // 宁可多留一个工具，也不能把真正在飞的调用当成过期扔掉（那会让模型拿不到结果）。
    const age = turn > 0 && entry.turn > 0 ? turn - entry.turn : null
    if (expiryTurns > 0 && age !== null && age >= expiryTurns) {
      expired.push({ callId, name: entry.name, turn: entry.turn, age })
      continue
    }
    pending.push(entry.name)
  }

  expired.sort((left, right) => left.turn - right.turn || (left.callId < right.callId ? -1 : 1))
  return { pending: [...new Set(pending)].sort(), chain: [...chain].sort(), query, expired, cursor }
}
