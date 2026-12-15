import { sourcePrefixOf } from './source-prior.js'
/**
 * 预测式预热（predictive warmup）—— **纯函数**，同输入同输出，无 ctx / wall clock / 随机。
 *
 * 目标：在模型「开口要工具」之前，把大概率会用到的隐藏工具提前放进 allow。
 * 省的不是「这一轮」的 schema，而是「模型想到要调、却要先 tool_permission on 一次」
 * 往返的轮次成本 —— 预热工具自带租期（lease），到期未调用自动回收，
 * 回收复用运行期已有的每轮重算点（见 src/index.ts 的 pre-step 块），不新造回收路径。
 *
 * 三个信号按优先级（同一工具多信号命中取最高优先级）：
 *  a) query 意图关键词 → 工具名前缀映射（warmup.intentMap，可配置）
 *  b) 转移矩阵：callHistory 里 A→B 的共现（turn 差 ≤ 1），B 未 visible 时预开
 *  c) 会话阶段：turn ≤ 3 且工具池大时，预开 coreTools 候选集
 *
 * 候选宇宙（哪些工具有资格被预热）：
 *  - 显式给的 `pool`（运行期传「已知工具全表」）→ 优先用它，信号 a 才能命中从未用过的工具；
 *  - 没给 pool → 退回 callHistory 里出现过的工具 ∪ coreTools。
 * 「未 visible」= 不在 visibleTools（当前已放行）里 —— 已可见的工具没有预热价值。
 *
 * 硬约束：
 *  - 输出上限 maxWarmup，截断按（信号优先级, 分数降序, 名字升序）——确定性排序；
 *  - 入参防御性归一化：坏输入当空集处理，绝不抛（fail-open 在调用方）。
 */

/** 一个工具的最小画像（名字 + 一行描述，够做前缀匹配与展示） */
export type PredictTool = {
  name: string
  description?: string
}

/** 一次调用（工具名 + 轮次） */
export type PredictCall = {
  tool: string
  turn: number
}

export type PredictWarmupInput = {
  /** 当前可见（已放行）的工具：不在其中的候选才有预热价值 */
  visibleTools: PredictTool[]
  /** 本会话调用历史（按时间序；运行期传最近窗口） */
  callHistory: PredictCall[]
  /** 本轮用户 query（信号 a 的输入） */
  currentQuery: string
  /** 本轮轮次（与 callHistory.turn 同源） */
  currentTurn: number
  /** 可选先验：A→B 共现计数（运行期增量维护；测试直接给） */
  transitionCounts?: Map<string, Map<string, number>>
  /** 可选候选宇宙：已知工具全表（运行期传 known−SELF；缺省退回 callHistory ∪ coreTools） */
  pool?: PredictTool[]
}

export type PredictWarmupOptions = {
  /** 总开关（调用方读 cleanup.warmup.enabled；纯函数本身恒算） */
  enabled?: boolean
  /** 预热上限（截断） */
  maxWarmup?: number
  /** 关键词（小写匹配）→ 工具名前缀列表 */
  intentMap?: Record<string, string[]>
  /** 是否启用转移矩阵信号（默认 true） */
  useTransition?: boolean
  /** 阶段信号（c）的核心候选集：coreTools 配置值或自适应核心 */
  coreTools?: string[]
  /** 工具池达到该规模才算「大池子」（默认 20） */
  bigPoolThreshold?: number
  /** turn ≤ 该值算会话前期（默认 3） */
  earlyTurns?: number
  /**
   * 来源先验（source-prior.ts 的 Map）：来源调用率低于 sourcePriorThreshold 的
   * 新接入工具马上会被 cleanup 判死 —— 不预热（分母口径一致）。
   * 未提供 = 不过滤（fail-open）。
   */
  sourcePriors?: Map<string, number>
  /** 先验阈值（默认 0.05） */
  sourcePriorThreshold?: number
}

export type PredictWarmupResult = {
  /** 建议预热的工具名（确定性排序后截断） */
  warmup: string[]
  /** 工具 → 人类可读理由（与 warmup 同键） */
  reasons: Record<string, string>
}

/** 信号优先级：a > b > c（截断时先满足高优先级信号） */
const SIGNAL_ORDER: Record<'a' | 'b' | 'c', number> = { a: 0, b: 1, c: 2 }

/** 模式匹配（与 index.ts matchesTool 同语义：精确 / 前缀_ / 前缀* / @scope） */
function matchesName(name: string, pattern: string): boolean {
  if (typeof name !== 'string' || typeof pattern !== 'string') return false
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  if (pattern.endsWith('_')) return name.startsWith(pattern)
  if (pattern.startsWith('@')) return name.startsWith(pattern)
  return name === pattern
}

/** 防御性归一：数组 → PredictTool[]；其余 → [] */
function normalizeTools(tools: unknown): PredictTool[] {
  if (!Array.isArray(tools)) return []
  const out: PredictTool[] = []
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    const name = String((tool as { name?: unknown })?.name ?? '')
    if (name !== '') out.push({ name, description: String((tool as { description?: unknown })?.description ?? '') })
  }
  return out
}

function normalizeCalls(calls: unknown): PredictCall[] {
  if (!Array.isArray(calls)) return []
  const out: PredictCall[] = []
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue
    const tool = String((call as { tool?: unknown })?.tool ?? '')
    const turn = Number((call as { turn?: unknown })?.turn)
    if (tool !== '' && Number.isFinite(turn)) out.push({ tool, turn })
  }
  return out
}

function normalizeIntentMap(map: unknown): Record<string, string[]> {
  if (!map || typeof map !== 'object') return {}
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
    if (typeof key !== 'string' || key === '') continue
    if (!Array.isArray(value)) continue
    const prefixes = value.filter((item): item is string => typeof item === 'string' && item !== '')
    if (prefixes.length > 0) out[key] = prefixes
  }
  return out
}

/** 候选宇宙：显式 pool 优先；否则 callHistory 出现过的工具 */
function buildUniverse(pool: PredictTool[], calls: PredictCall[]): PredictTool[] {
  if (pool.length > 0) return pool
  const seen = new Set<string>()
  const out: PredictTool[] = []
  for (const call of calls) {
    if (seen.has(call.tool)) continue
    seen.add(call.tool)
    out.push({ name: call.tool })
  }
  return out
}

/** 信号 a：query 命中关键词 → 前缀匹配到的隐藏工具 */
function intentMatches(
  hidden: PredictTool[],
  query: string,
  intentMap: Record<string, string[]>,
): Array<{ tool: PredictTool; keywords: string[] }> {
  if (typeof query !== 'string' || query === '' || Object.keys(intentMap).length === 0) return []
  const lowered = query.toLowerCase()
  const out: Array<{ tool: PredictTool; keywords: string[] }> = []
  for (const tool of hidden) {
    const hits: string[] = []
    for (const [keyword, prefixes] of Object.entries(intentMap)) {
      if (!lowered.includes(keyword.toLowerCase())) continue
      if (prefixes.some((prefix) => matchesName(tool.name, prefix))) hits.push(keyword)
    }
    if (hits.length > 0) out.push({ tool, keywords: [...new Set(hits)].sort() })
  }
  return out
}

/** 信号 b：A→B 共现计数（turn 差 ≤ 1）；返回候选工具 → {分数, 理由} */
function transitionMatches(
  universe: Set<string>,
  visible: Set<string>,
  calls: PredictCall[],
  prior: Map<string, Map<string, number>> | undefined,
): Map<string, { score: number; reason: string }> {
  const observed = new Map<string, Map<string, number>>()
  for (let i = 0; i < calls.length; i += 1) {
    const left = calls[i]
    if (!left || !left.tool) continue
    for (let j = 0; j < calls.length; j += 1) {
      if (i === j) continue
      const right = calls[j]
      if (!right || !right.tool || right.tool === left.tool) continue
      if (Math.abs(Number(right.turn) - Number(left.turn)) > 1) continue
      const inner = observed.get(left.tool) ?? new Map<string, number>()
      inner.set(right.tool, (inner.get(right.tool) ?? 0) + 1)
      observed.set(left.tool, inner)
    }
  }
  // 先并先验、再并观测（先验是运行期增量维护的完整计数，观测是本轮窗口）
  const merged = new Map<string, Map<string, number>>()
  const mergeInto = (source: Map<string, Map<string, number>> | undefined): void => {
    if (!source) return
    for (const [from, inner] of source) {
      const target = merged.get(from) ?? new Map<string, number>()
      for (const [to, count] of inner) target.set(to, (target.get(to) ?? 0) + Number(count))
      merged.set(from, target)
    }
  }
  mergeInto(prior)
  mergeInto(observed)

  const out = new Map<string, { score: number; reason: string }>()
  for (const [from, inner] of merged) {
    for (const [to, count] of inner) {
      if (count <= 0) continue
      if (visible.has(to) || !universe.has(to)) continue
      const existing = out.get(to)
      if (!existing || count > existing.score) {
        out.set(to, {
          score: count,
          reason: `transition:${from}→${to} 共现 ${count} 次（turn 差 ≤ 1）`,
        })
      }
    }
  }
  return out
}

/** 信号 c：会话前期 + 大池子 → 预开 coreTools 候选集中不可见的 */
function phaseMatches(
  hidden: PredictTool[],
  currentTurn: number,
  poolSize: number,
  coreTools: string[],
  earlyTurns: number,
  bigPoolThreshold: number,
): Map<string, string> {
  const out = new Map<string, string>()
  if (!(currentTurn > 0 && currentTurn <= earlyTurns)) return out
  if (poolSize < bigPoolThreshold) return out
  for (const tool of hidden) {
    if (coreTools.includes(tool.name)) {
      out.set(tool.name, `phase:会话前期 turn=${currentTurn} 且工具池 ${poolSize} 个（≥${bigPoolThreshold}），预开核心候选${tool.name}`)
    }
  }
  return out
}

/**
 * 算一轮预热建议。
 *
 * @returns warmup（截断后）+ reasons；入参不合法时按空输入处理（不抛）
 */
export function predictWarmup(input: PredictWarmupInput, options: PredictWarmupOptions = {}): PredictWarmupResult {
  const visibleTools = normalizeTools(input?.visibleTools)
  const pool = normalizeTools(input?.pool)
  const calls = normalizeCalls(input?.callHistory)
  const query = typeof input?.currentQuery === 'string' ? input.currentQuery : ''
  const currentTurn = Number(input?.currentTurn) > 0 ? Number(input.currentTurn) : 0
  const visible = new Set(visibleTools.map((tool) => tool.name))
  const universeTools = buildUniverse(pool, calls)
  const universe = new Set(universeTools.map((tool) => tool.name))
  let hidden = universeTools.filter((tool) => !visible.has(tool.name))
  // 来源先验过滤：低先验工具会被 cleanup 直接判死，不进预热候选
  const priors = options?.sourcePriors
  if (priors) {
    const priorThreshold = Math.max(0, Number(options?.sourcePriorThreshold ?? 0.05) || 0)
    hidden = hidden.filter((tool) => {
      const prefix = sourcePrefixOf(tool.name)
      if (!prefix) return true // 无来源层（普通工具）：不受先验影响
      const rate = priors.get(prefix)
      return rate === undefined || rate >= priorThreshold
    })
  }
  const maxWarmup = Math.max(0, Math.floor(Number(options?.maxWarmup ?? 3)))
  const intentMap = normalizeIntentMap(options?.intentMap)
  const useTransition = options?.useTransition !== false
  const coreTools = Array.isArray(options?.coreTools)
    ? options.coreTools.filter((name): name is string => typeof name === 'string' && name !== '')
    : []
  const earlyTurns = Math.max(1, Number(options?.earlyTurns ?? 3))
  const bigPoolThreshold = Math.max(1, Number(options?.bigPoolThreshold ?? 20))

  const scored: Array<{ name: string; signal: 'a' | 'b' | 'c'; score: number; reason: string }> = []

  // a) 意图关键词
  for (const hit of intentMatches(hidden, query, intentMap)) {
    scored.push({
      name: hit.tool.name,
      signal: 'a',
      score: hit.keywords.length,
      reason: `intent:query 命中关键词「${hit.keywords.join('、')}」→ 前缀匹配 ${hit.tool.name}`,
    })
  }

  // b) 转移矩阵（同样排除低先验工具：与 cleanup 的分母口径一致）
  if (useTransition) {
    const priorOk = new Set(hidden.map((tool) => tool.name))
    for (const [name, info] of transitionMatches(universe, visible, calls, input?.transitionCounts)) {
      if (!priorOk.has(name)) continue
      scored.push({ name, signal: 'b', score: info.score, reason: info.reason })
    }
  }

  // c) 会话阶段
  for (const [name, reason] of phaseMatches(hidden, currentTurn, universeTools.length, coreTools, earlyTurns, bigPoolThreshold)) {
    scored.push({ name, signal: 'c', score: 1, reason })
  }

  // 确定性排序：信号优先级 → 分数降序 → 名字升序；同名多信号取最高优先级（同分取先出现者）
  const best = new Map<string, { signal: 'a' | 'b' | 'c'; score: number; reason: string }>()
  for (const item of scored) {
    const existing = best.get(item.name)
    if (!existing) {
      best.set(item.name, { signal: item.signal, score: item.score, reason: item.reason })
      continue
    }
    if (SIGNAL_ORDER[item.signal] < SIGNAL_ORDER[existing.signal]) {
      best.set(item.name, { signal: item.signal, score: item.score, reason: item.reason })
    } else if (SIGNAL_ORDER[item.signal] === SIGNAL_ORDER[existing.signal] && item.score > existing.score) {
      best.set(item.name, { signal: item.signal, score: item.score, reason: item.reason })
    }
  }
  const ordered = [...best.entries()]
    .sort((left, right) => {
      const bySignal = SIGNAL_ORDER[left[1].signal] - SIGNAL_ORDER[right[1].signal]
      if (bySignal !== 0) return bySignal
      if (right[1].score !== left[1].score) return right[1].score - left[1].score
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
    })
    .slice(0, Math.max(0, maxWarmup))

  const reasons: Record<string, string> = {}
  for (const [name, info] of ordered) reasons[name] = info.reason
  return { warmup: ordered.map(([name]) => name), reasons }
}
