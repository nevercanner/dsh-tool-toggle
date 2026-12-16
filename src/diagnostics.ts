/**
 * 诊断埋点：把「每次请求组装完成的工具定义」按行记进 JSONL。
 *
 * 设计约束（都来自任务书）：
 *  - 关闭时零额外开销：调用方在 disabled 时**根本不构造**本模块的实例，
 *    也不做 schema 深拷贝/序列化（构造点在 src/index.ts 的 apply 里）。
 *  - 只存 query 的长度与哈希，不存原文。
 *  - 估算函数只有 `estimateTokens()` 一个（见 src/tokenize.ts），标识写进每条记录。
 *  - 写失败不抛：一条 warn，之后不再重试，避免每轮刷屏。
 *
 * 记录口径说明（很重要，报告按它算占比）：
 *  `enabledTools` = 本步真正进入模型请求的定义集合（宿主 `tools.schemas(agent)`），
 *  与 `restrict()` 过滤后的 `view().visible` 同源；`estimatedDefinitionTokens`
 *  是对 `{name, description, parameters}` 这个模型可见投影做的 chars/4 估算。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { estimateTokens, TOKEN_ESTIMATOR } from './tokenize.js'

/** 一个工具的模型可见定义及其 token 估算 */
export type ToolTokenEntry = {
  name: string
  estimatedDefinitionTokens: number
}

/** JSONL schema 版本（31：字段演进时消费方 tool-report 按版本分支；未知版本按 1 处理） */
export const SCHEMA_VERSION = 1

/** 一行 JSONL：一次请求（一步）的完整画像 */
export type ToolUsageRecord = {
  /** 写入时刻（ms）。清理逻辑不许读 wall clock，但诊断排序需要时间戳 */
  ts: number
  sessionId: string
  /** 会话内第几轮（用户消息计数，从 1 开始） */
  turn: number
  /** 本轮内第几步（宿主 pre-step 的 step 序号，可能缺省） */
  step?: number
  /** 本轮用户输入的长度（不存原文） */
  queryLen: number
  /** 本轮用户输入的 sha256 前 16 位（不存原文） */
  queryHash: string
  /** 本步进入请求的工具定义（按 token 降序） */
  enabledTools: ToolTokenEntry[]
  /** 定义 token 总计（与 11k 基线同口径） */
  toolDefinitionTokens: number
  /** 本轮已被模型调用的工具名（去重、按首次出现顺序） */
  calledThisTurn: string[]
  /** 本会话跨轮累计调用次数 */
  callCountTotal: number
  /** 每个工具在本会话的累计调用次数（报告用来判定死 schema） */
  callCounts: Record<string, number>
  /** 估算器标识，报告据此拒绝混口径数据 */
  estimator: string
  /**
   * 本次请求的 allow 签名是否命中 schema token 缓存（schema-cache.ts）。
   * 只在汇总层消费：逐轮看「缓存到底省没省」，不参与任何判定。
   */
  schemaCacheHit?: boolean
  /**
   * token 估算来源（37 探测位）：'host' = 宿主 schema 自带 token 数；
   * 'estimate' = 本插件估算（当前唯一来源）。undefined = 未探测。
   */
  tokenSource?: 'host' | 'estimate'
  /**
   * 本轮是否命中宿主压缩事件（43 对账）：true = 前缀失效可能由压缩器导致；
   * undefined/false = 旧记录或未探测（汇总层按 unattributed 处理）。
   */
  compactionThisTurn?: boolean
  /**
   * 本轮裁剪模式判定原因（33 观测补强）：stable = 维持保守是主动选择；
   * insufficient-data = 开关开着但签名不足 2 条（fail-open 走稳定）；
   * below-threshold = 命中率过低切激进。undefined = 未跑过 cleanup。
   */
  cacheTrimReason?: 'stable' | 'insufficient-data' | 'below-threshold'
  /**
   * 中断探测位命中的事件名（39 观测补强）：命中哪个名字一目了然；
   * null = 探测过但宿主不认任何候选名（诚实降级，不是「没中断」）。
   */
  interruptEventProbed?: string | null
  /** JSONL schema 版本（31）：字段演进时消费方按版本分支 */
  schemaVersion?: number
  /**
   * 本轮清理的决定归因（cleanup 保护规则 + score + source-prior）。
   * kept/dropped 各条目 {tool, reason}；只在汇总层消费（tool-report 的 reason 占比），
   * 不参与任何判定。cleanup 未开启或未跑过时为 undefined。
   */
  decision?: {
    kept: Array<{ tool: string; reason: string }>
    dropped: Array<{ tool: string; reason: string }>
  }
}

export type DiagnosticsOptions = {
  /** JSONL 落盘路径（可为相对路径，相对进程 cwd） */
  path: string
  /** 失败时上报（插件里传 ctx.logger.warn，前缀由调用方统一） */
  warn: (message: string) => void
  /** 时间源，测试可注入 */
  now?: () => number
}

export type Diagnostics = {
  readonly path: string
  /** 追加一行；内部 try/catch，失败只 warn 一次 */
  record(entry: Omit<ToolUsageRecord, 'ts' | 'estimator'>): void
  /** 已写入行数（测试断言用） */
  count(): number
  /** 诊断 JSONL 的落盘路径（构造时传入；本模块不碰 cwd 语义，不承诺绝对化） */
  resolvedPath(): string
}

export function createDiagnostics(options: DiagnosticsOptions): Diagnostics {
  const { path, warn } = options
  const now = options.now ?? (() => Date.now())
  let ready = false
  let broken = false
  let written = 0

  const ensureDir = (): void => {
    if (ready) return
    mkdirSync(dirname(path), { recursive: true })
    ready = true
  }

  return {
    path,
    resolvedPath: () => path,
    count: () => written,
    record(entry) {
      if (broken) return
      try {
        ensureDir()
        const line = JSON.stringify({ ...entry, ts: now(), estimator: TOKEN_ESTIMATOR })
        appendFileSync(path, `${line}\n`, 'utf8')
        written += 1
      } catch (error) {
        broken = true
        warn(`写入诊断 JSONL 失败，已停止埋点：${String(error)}`)
      }
    },
  }
}

/** 把工具定义投影估算成条目（供 index.ts 与测试共用，保证口径一致） */
export function tokensOfDefinition(definition: {
  name: string
  description?: unknown
  parameters?: unknown
}): ToolTokenEntry {
  return {
    name: definition.name,
    estimatedDefinitionTokens: estimateTokens({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
    }),
  }
}
