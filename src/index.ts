/**
 * dsh-tool-toggle —— 会话级工具开关（省 token）
 *
 * 思路：不卸载插件、不重启，用 `tools.restrict()` 把"继承面"的工具按白名单收窄。
 *  - 默认只放行 CORE_TOOLS（那几个真正每轮都用的）
 *  - 其余工具在下一轮请求的 schema 里直接消失 → 前缀 token 立减
 *  - 模型/用户通过 tool_toggle 工具按需打开分组
 *
 * 为什么 restrict 能省 token：dsh-tools 的 wireSchemas() 用 `view(scope).visible`
 * 生成 tools 数组；restrict 给该 scope 的 inherited surface 加 filter，
 * 被过滤掉的工具既不进 schema 也不进 lookup。
 *
 * 开关存在 agent session 的 plugin 记录里（按 agent 隔离），
 * 重启会话后回到默认集合（核心工具 + dev_* 默认常驻）；临时开关在轮末回收。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { createDiagnostics, tokensOfDefinition, SCHEMA_VERSION, type ToolUsageRecord } from './diagnostics.js'
import { planCleanup, type CleanupDecision } from './cleanup.js'
import { predictWarmup } from './predict.js'
import { resolveThreshold } from './adaptive-threshold.js'
import { computeCacheHitRate, resolveTrimMode } from './cache-aware.js'
import { markSourcesRemoved, transientDrops } from './transient-source.js'
import { clearInflightOnInterrupt } from './interrupt.js'
import { createSchemaCache, estimateToolTokens, stableSchemaHash } from './schema-cache.js'
import { loadSourcePriors, sourcePriorOf, type SourcePriors } from './source-prior.js'
import { dashboardHandler, type DashboardRouteDeps } from './dashboard.js'
import { collectHistory } from './history.js'
import {
  createExpiryState,
  evaluateExpiry,
  expiryDequeue,
  expiryEnqueue,
  type ExpiryState,
} from './expiry.js'

/**
 * 全仓唯一的 token 估算口径（chars/4）。测试与脚本从入口 re-export 拿，
 * 保证「报告里的 token」「测试断言的 token」与运行时埋点是同一个实现。
 */
export { estimateTokens, TOKEN_ESTIMATOR } from './tokenize.js'

export const name = 'dsh-tool-toggle'
export const inject = ['tools', 'agents', 'systemPrompt']

/**
 * 插件自己的开关工具。
 *
 * 它们永远放行（否则「关得太多」时会话被锁死、再也开不回来），
 * 同时不进清理候选、不进死 schema 的分母 —— 它们是基础设施，
 * 不是「模型可能用到的工具」，算进去只会让指标失真。
 */
export { SELF_TOOLS, DEFAULT_CONTEXT_TOOLS } from './constants.js'
import { SELF_TOOLS, DEFAULT_CONTEXT_TOOLS } from './constants.js'
import { renderToolGraph } from './graph.js'
import type { GraphDependency } from './graph.js'
import { ToolRegistry, seedBuiltinTools, type ToolRegistryEntry, type ToolRegistration } from './tool-registry.js'
import {
  DEFAULT_GROUPS,
  DEFAULT_CORE_CANDIDATES,
  DEFAULT_AUTOPICK_LIMIT,
  DEFAULT_OWN_LAYER_PREFIXES,
  type ToolTrait,
} from './tool-catalog.js'

/**
 * 运行时注册表：主程序唯一的工具名单来源。启动时登记内置工具与启发式元数据，
 * 之后新增工具由插件 registerTool() 注入，无需改主程序。
 */
const registry = new ToolRegistry()

/** 注册一条工具并返回处置器；重复/缺名明确报错，调用方捕获降级 warn，不静默失败。 */
function registerTool(registration: ToolRegistration, warn?: (message: string) => void): () => void {
  try {
    return registry.register(registration)
  } catch (error) {
    warn?.('[dsh-tool-toggle] registerTool 失败：' + String(error))
    return () => {}
  }
}

/** 兼容层：惰性登记尚未注册的工具（旧插件未调用 registerTool 也能被识别和调用）。 */
function ensureTool(name: string): ToolRegistryEntry {
  return registry.ensure(name)
}

/** 是否为插件自带的开关工具（注册表 self 角色，避免主程序内联名单）。 */
function isSelfTool(name: string): boolean {
  return registry.hasRole(name, 'self')
}

/** 是否为上下文管理基础设施工具（注册表 context 角色）。 */
function isContextTool(name: string): boolean {
  return registry.hasRole(name, 'context')
}

/** 插件自带开关工具名（按注册顺序）。 */
function selfToolNames(): string[] {
  return registry.list().filter((entry) => entry.trait.roles?.includes('self')).map((entry) => entry.name)
}

/** 上下文管理基础设施工具名（按注册顺序）。 */
function contextToolNames(): string[] {
  return registry.list().filter((entry) => entry.trait.roles?.includes('context')).map((entry) => entry.name)
}

export { registerTool, ensureTool, registry }
export type { ToolRegistryEntry, ToolRegistration } from './tool-registry.js'
export { ToolRegistry, ToolRegistryError, seedBuiltinTools } from './tool-registry.js'
export {
  DEFAULT_GROUPS,
  DEFAULT_CORE_CANDIDATES,
  BUILTIN_TOOL_METADATA,
  mergeToolTrait,
  type ToolTrait,
} from './tool-catalog.js'

/**
 * 默认常驻的开发工具模式（dsh-super-injector 的 dev_*）。
 *
 * 新会话里这些工具尚未被调用，普通清理会把它们当死 schema forceDenied，
 * 模型随后误判「dev 工具坏了」。默认同时放进 defaultAllow（展开成真实工具名）
 * 与 cleanup.protect（pinned，永不自动卸载）；它们仍可被显式 off/deny，
 * 与 self/context 基础设施的「绕过 deny」不同。两项都显式设为 [] 即回到旧行为。
 */
export const DEFAULT_DEV_TOOL_PATTERNS = ['dev_*'] as const

/** 本机常驻模式（defaultAllow + cleanup.protect 共用）：nebula（dsh-memory 星云记忆）、read/edit/todo_write（对话基础读写与待办工具）。默认放行并 pin，避免每轮被 cleanup 判成死 schema 卸掉；仍可被显式 deny/off 关闭。 */
export const DEFAULT_PERSISTENT_TOOL_PATTERNS = ['nebula', 'read', 'edit', 'todo_write'] as const

/** 默认核心工具：不确定就留空的分类，工具名写全名 */
export const Config = z.object({
  /** 总开关：false 时本插件完全不生效（回归原始全量 schema） */
  enabled: z.boolean().default(true),
  /**
   * 默认放行的工具名/模式（未列出的工具默认隐藏）。
   * coreTools 只暴露最高频的工具；dev_* 默认经此白名单展开，新会话无需先申请。
   * 显式 [] 可关闭这项默认（与 cleanup.protect 一起关闭才回到旧行为）。
   */
  // 旧默认是 12 个 core：短会话里 6–8 个从没被调用，等于每轮白付这笔 schema（fixture 实测 39.87% 死重）。
  coreTools: z
    .array(z.string())
    .default([]),
  /**
   * 上下文管理工具（billion-context 的 compress/decompress/search_context/acp_status 等）：
   * 与 SELF_TOOLS 同级的常驻基础设施 —— 永远放行、绕过 deny、不进清理候选。
   *
   * 病灶（v0.9.1 修复）：它们曾是普通工具，默认被 restrict 隐藏 → 请求工具面里没有
   * compress → billion-context 判定 surface=off，压缩提醒 ARMED-SUPPRESSED 发不出去，
   * 后台自动压缩同样拿不到工具面。清空此列表可退回「按普通工具对待」。
   */
  contextTools: z
    .array(z.string())
    .default([...DEFAULT_CONTEXT_TOOLS]),
  /** 分组定义：group -> 工具名列表（tool_toggle 打开一组 = 放行这组） */
  groups: z
    .dict(z.array(z.string()))
    .default(DEFAULT_GROUPS),
  /**
   * 每轮默认：不需要任何调用就生效的允许/禁止清单（模式串，支持 name、prefix*、prefix_）。
   *
   * 与 `tool_permission` 的会话级默认叠加，优先级：禁止 > 允许 > coreTools。
   */
  defaultAllow: z.array(z.string()).default([...DEFAULT_DEV_TOOL_PATTERNS, ...DEFAULT_PERSISTENT_TOOL_PATTERNS]),
  defaultDeny: z.array(z.string()).default([]),
  /**
   * 临时打开/禁止是否只作用于**当前一轮**：
   * true（默认）—— 本轮结束后自动回收，下一轮回到默认集合；
   * false —— 临时操作等同会话级操作，直到手动 reset。
   */
  turnScoped: z.boolean().default(true),
  /** PTC 会话感知：auto=自动判定（restrictable 与核心候选交集空且 known 非空），on=强制按 PTC 报告，off=关闭 */
  ptcAware: z.string().default('auto'),
  /**
   * 诊断埋点（阶段一）：把每一步真正进入请求的工具定义与调用情况按行写 JSONL，
   * 先把「30k 里到底谁在涨」量化出来，再谈怎么关。
   *
   * 默认关闭且零开销：关闭时不注册监听、不深拷贝 schema、不碰文件系统。
   * 环境变量 `DSH_TOOL_TOGGLE_DIAG=1` 可强制打开（免改 profile 配置）。
   */
  diagnostics: z
    .object({
      enabled: z.boolean().default(false),
      /** JSONL 落盘路径；相对路径按进程 cwd 解析 */
      path: z.string().default('diagnostics/tool-usage.jsonl'),
      /**
       * 可视化面板（工具 schema 节省）：Host 路由 /tool-toggle/* + 右侧栏 tab。
       * 关闭时路由不注册（404），Browser 面板显示「未启用」。
       */
      dashboard: z
        .object({
          enabled: z.boolean().default(true),
          /** 参考列，不参与差值（默认 11000） */
          baselineTokens: z.number().default(11000),
          exportFormats: z.array(z.string()).default(['md', 'json', 'html']),
          compareEnabled: z.boolean().default(false),
        })
        .default({ enabled: true, baselineTokens: 11000, exportFormats: ['md', 'json', 'html'], compareEnabled: false }),
    })
    .default({ enabled: false, path: 'diagnostics/tool-usage.jsonl', dashboard: { enabled: true, baselineTokens: 11000, exportFormats: ['md', 'json', 'html'], compareEnabled: false } }),
  /**
   * 每轮强制清理（阶段二）：**不问模型**，每轮请求组装前按
   * 「词面相关 + 时间衰减 + 保护规则」算出该卸谁，写进 `forceDenied`。
   *
   * 为什么不问模型：MemTool 的数据显示让模型自主关闭只有 0–60% 有效，
   * workflow 式强制判断能到 90–94%。代价是增删工具会打断前缀缓存，
   * 所以清理只在「本轮没有相关调用」时动手，且 core/pin/pending 一律豁免。
   */
  cleanup: z
    .object({
      /** 默认开：这是本插件省 token 的主手段；关掉即回到纯手工开关 */
      enabled: z.boolean().default(true),
      /** 时间衰减窗口（轮）：超过这么多轮没调用过，recency 归零 */
      lookbackTurns: z.number().default(5),
      /** 低于该分数即卸载（0–1） */
      dropThreshold: z.number().min(0).max(1).default(0.5),
      /**
       * 显式 pin：永不自动卸载（工具名/前缀/分组，写法同 names）。
       * 默认含 dev_*：未调用的开发工具也保留；显式 [] 关闭保护。
       */
      protect: z.array(z.string()).default([...DEFAULT_DEV_TOOL_PATTERNS, ...DEFAULT_PERSISTENT_TOOL_PATTERNS]),
      /**
       * coreTools 是否永久豁免清理。
       *
       * **默认 false**：core 不再无条件常开。常开会让「本会话用不到的基础工具」
       * 变成结构性死 schema（实测 fixture 39.87%、真实会话 59.96%），与
       * 「关得更准」相悖。设为 true 则回到「core 永远在请求里」的老行为。
       */
      protectCore: z.boolean().default(false),
      /**
       * core 的宽松阈值乘子（仅 protectCore:false 时生效）：判定阈值 =
       * dropThreshold × coreGrace。0.5 = core 只需一半分数就能留，用过的
       * core 在 lookback 窗口内稳留；一直没用的照样被清。
       */
      coreGrace: z.number().default(0.5),
      /**
       * 未回调用的驻留期（轮，含发出轮）：`tool/call` 有、`tool/result` 迟迟没有时，
       * 超过这么多轮就退出 `inflight` 保护，交回打分判定。
       *
       * 为什么必须有：旧实现只认「call 进、result 出」，一个结果永远不回（回合被中断、
       * agent 被 kill、落盘截断）就把那个工具**永久** pin 住 —— 而且指标上看不出来
       * （它每轮都被算成在用）。真实会话实测 `callsWithoutResult = 0`，本机没踩到；
       * 但 fork 会话、异常中断会话最容易踩，而那些样本恰好最难复现。
       *
       * 默认 2 = 发出轮 + 下一轮仍受保护；之后交给 `usage` 的时间衰减兜底
       * （`lookbackTurns` 窗口内它还是高分，不会被立刻卸掉）。
       * 0 = 永不回收（旧行为），只在调试时用。
       */
      pendingExpiryTurns: z.number().default(2),
      /**
       * 调用级临时令牌（expiry）：`tool/call` 有、`tool/result` 迟迟没有时，
       * 由 callId 生命周期决定临时禁止，而不是由轮次打分。
       *
       * 本轮只实现 `'call'`（默认）。`'turn'` / `'ttl'` 是**配置位**：
       * 配了会 warn「未实现」并回退 `'call'`，不静默改变行为。
       */
      /**
       * 预测式预热（默认关闭）：在模型开口要工具前，把大概率会用的隐藏工具提前放进 allow。
       * 预热工具有租期：到期未调用自动回收（复用 cleanup.expiry.stableTurns 口径），
       * 不新造回收路径 —— 回收挂在 pre-step 已有的每轮重算点上。
       */
      warmup: z
        .object({
          enabled: z.boolean().default(false),
          /** 一次最多预热几个工具（截断） */
          maxWarmup: z.number().default(3),
          /** query 关键词（小写匹配）→ 工具名前缀；命中即预开匹配的隐藏工具 */
          intentMap: z.dict(z.array(z.string())).default({}),
          /** 是否启用转移矩阵信号（callHistory 里 A→B 共现，turn 差 ≤ 1） */
          useTransition: z.boolean().default(true),
          /** 意图词表外部文件（~/ 展开；改词表不用重编译插件） */
          intentMapPath: z.string().default(''),
        })
        .default({ enabled: false, maxWarmup: 3, intentMap: {}, useTransition: true }),
      /**
       * 自适应 dropThreshold（默认关闭）：短会话用宽松阈值 0.5，巨会话用 giantThreshold。
       * 关闭时恒返回配置 dropThreshold —— 现有矩阵门槛不受影响。
       */
      adaptiveThreshold: z
        .object({
          enabled: z.boolean().default(false),
          /** turn < 该值算短会话 */
          shortSessionTurns: z.number().default(30),
          /** 可见工具数 < 该值才算「非巨会话」 */
          giantToolPool: z.number().default(120),
          /** 巨会话阈值（与短会话的 0.5 对照） */
          giantThreshold: z.number().min(0).max(1).default(0.3),
          /** 25. 二阶校准：连续 N 轮观测占比达标 → 阈值放宽/收紧（滞回防振荡） */
          secondOrder: z
            .object({
              enabled: z.boolean().default(true),
              rounds: z.number().default(3),
              relaxBelow: z.number().min(0).max(1).default(0.05),
              tightenAbove: z.number().min(0).max(1).default(0.2),
              relaxedThreshold: z.number().min(0).max(1).default(0.6),
              tightenedThreshold: z.number().min(0).max(1).default(0.25),
            })
            .default({ enabled: true, rounds: 3, relaxBelow: 0.05, tightenAbove: 0.2, relaxedThreshold: 0.6, tightenedThreshold: 0.25 }),
        })
        .default({ enabled: false, shortSessionTurns: 30, giantToolPool: 120, giantThreshold: 0.3 }),
      /**
       * 缓存命中率分叉（33）：「稳定 > 裁剪」的前提是前缀缓存命中率高。命中率
       * （allow 签名相邻不变占比）低于 minHitRate 时切激进模式，用 aggressiveThreshold
       * 裁剪；否则维持配置阈值。数据不足（<2 条签名）fail-open 走稳定模式。
       * 默认关闭 —— 现有矩阵门槛不受影响。
       */
      cacheAware: z
        .object({
          enabled: z.boolean().default(false),
          /** 命中率低于该值切激进模式（默认 0.5） */
          minHitRate: z.number().min(0).max(1).default(0.5),
          /** 统计窗口（条签名，默认 10） */
          windowTurns: z.number().default(10),
          /** 激进模式的 dropThreshold（默认 0.35） */
          aggressiveThreshold: z.number().min(0).max(1).default(0.35),
        })
        .default({ enabled: false, minHitRate: 0.5, windowTurns: 10, aggressiveThreshold: 0.35 }),
      /**
       * 瞬态来源在线校验（38）：某来源前缀的工具批接入后下轮整体消失（seenTwice
       * 阈值），判该来源为瞬态 —— 下批接入直接判 dropped（reason="transient-source"），
       * 不等离线先验。来源前缀提取口径同 sourcePrior（mcp__server__）。
       * 默认关闭。
       */
      transientSource: z
        .object({
          enabled: z.boolean().default(false),
          /** 来源工具整体消失累计次数达到该值判瞬态（默认 2） */
          threshold: z.number().default(2),
        })
        .default({ enabled: false, threshold: 2 }),
      /**
       * own-layer 用量上报（35）：汇总诊断 JSONL 里 own-layer 前缀工具的调用次数，
       * 让 ops 层看见「19 个里 14 个整会话没调用」。只读汇总，零行为影响。
       */
      ownLayer: z
        .object({
          enabled: z.boolean().default(true),
          /** own-layer 前缀表（与 dashboard.ts 的 OWN_LAYER_PREFIXES 同源口径） */
          prefixes: z.array(z.string()).default([...DEFAULT_OWN_LAYER_PREFIXES]),
        })
        .default({ enabled: true, prefixes: [...DEFAULT_OWN_LAYER_PREFIXES] }),
      /**
       * 来源级先验（巨会话地板）：新接入工具若来源前缀（如 mcp__rea__）在跨会话
       * 历史 JSONL 里的调用率低于 threshold，直接判 dropped（reason="source-prior"），
       * 不进打分分母。priors.json 缺失/损坏/超龄 → 整个特性 fail-open 回退旧口径。
       */
      sourcePrior: z
        .object({
          enabled: z.boolean().default(false),
          /** priors.json 路径（~/ 展开；默认 ~/.dsh/tool-toggle/priors.json） */
          path: z.string().default('~/.dsh/tool-toggle/priors.json'),
          /** 低于该调用率直接判 dropped（默认 0.05） */
          threshold: z.number().min(0).max(1).default(0.05),
          /** 文件 mtime 超过该天数视为过期、忽略（默认 30） */
          maxAgeDays: z.number().default(30),
        })
        .default({ enabled: false, path: '~/.dsh/tool-toggle/priors.json', threshold: 0.05, maxAgeDays: 30 }),
      expiry: z
        .object({
          /** 过期模式；只有 'call' 已实现，其余值回退 'call' 并留 warn */
          mode: z.string().default('call'),
          /** 连续 K 轮在用保持稳定：lastUsedTurn 落在最近这么多轮内的工具不被临时禁止 */
          stableTurns: z.number().default(2),
          /**
           * 结果未回的驻留窗口外宽限（轮）：超龄未回调用出队回收、工具恢复可用。
           * 与 pendingExpiryTurns（inflight 驻留）分开——后者 0 = 永不回收，不复用。
           */
          pendingRetentionTurns: z.number().default(2),
        })
        .default({ mode: 'call', stableTurns: 2 }),
    })
    .default({
      enabled: true,
      lookbackTurns: 5,
      dropThreshold: 0.5,
      protect: [...DEFAULT_DEV_TOOL_PATTERNS, ...DEFAULT_PERSISTENT_TOOL_PATTERNS],
      protectCore: false,
      coreGrace: 0.5,
      pendingExpiryTurns: 2,
      warmup: { enabled: false, maxWarmup: 3, intentMap: {}, useTransition: true },
      adaptiveThreshold: { enabled: false, shortSessionTurns: 30, giantToolPool: 120, giantThreshold: 0.3 },
      sourcePrior: { enabled: false, path: '~/.dsh/tool-toggle/priors.json', threshold: 0.05, maxAgeDays: 30 },
      expiry: { mode: 'call', stableTurns: 2 },
    }),
  /**
   * 群消息门禁：同一 agent 内把群消息**串行化**，处理一条再接一条。
   *
   * 为什么需要：宿主 `Inbox.claim()` 会把 `next-step` 目标的消息在**同一轮**
   * 里整体取走（`claim(target,turn)` 取全部 nextStep），群内互发一密就被合并成
   * 一轮并发处理。门禁改为按 `next-turn` 投递 —— 运行时的 `claim` 对 nextTurn
   * 只取 1 条（`mutate('next-turn', 0, 1, ...)`），于是天然一条一轮、FIFO。
   */
  gate: z.object({
    /** 总开关：false 时完全不介入入站路径 */
    enabled: z.boolean().default(true),
    /** 队列上限（条）；达到上限后拒绝新消息并回执发送方，不丢不合并已排队消息 */
    limit: z.number().default(5),
    /** 是否把队列状态暴露给 UI（tool_toggle 输出 + groupGate 服务） */
    showInUi: z.boolean().default(true),
  }),
  /**
   * 工具图（load-time 系统提示词段）：模型一加载就看到「有哪些工具 / 依赖 /
   * 怎么申请 / 什么情况被关闭 / 人用的常驻插件」。关掉即不注入该段。
   */
  graph: z.object({
    /** 总开关：false 时不注入工具图段 */
    enabled: z.boolean().default(true),
    /** 显式依赖声明：from 调用前需 to 已在场 */
    dependencies: z.array(z.object({ from: z.string(), to: z.string() })).default([]),
    /**
     * 人用的常驻插件（UI 插件，不注册模型工具）：在图中标注「常驻开启、不归工具开关管」。
     * 默认两个：提示词增强 + 提问引导。
     */
    humanPlugins: z.array(z.string()).default(['@lidaxi/prompt-enhance（提示词增强）', 'dsh-help-me-to-ask（提问引导）']),
  }),
})

export interface PluginConfig {
  enabled: boolean
  coreTools: string[]
  /** 上下文管理工具：常驻放行、绕过 deny、不进清理候选（缺省取 DEFAULT_CONTEXT_TOOLS） */
  contextTools?: string[]
  groups: Record<string, string[]>
  defaultAllow: string[]
  defaultDeny: string[]
  turnScoped: boolean
  ptcAware: string
    diagnostics: {
    enabled: boolean
    path: string
    /** 可视化面板；dashboard.enabled=false 时 Host 路由不注册（404） */
    dashboard?: {
      enabled?: boolean
      baselineTokens?: number
      exportFormats?: string[]
      compareEnabled?: boolean
    }
  }
  cleanup: {
    enabled: boolean
    lookbackTurns: number
    dropThreshold: number
    protect: string[]
    protectCore?: boolean
    coreGrace?: number
    /** 未回调用驻留期（轮）；缺省 2，0 = 永不回收 */
    pendingExpiryTurns?: number
    /** 预测式预热；默认关闭 */
    warmup?: {
      enabled?: boolean
      maxWarmup?: number
      intentMap?: Record<string, string[]>
      useTransition?: boolean
      /** 意图词表外部文件（~/ 展开） */
      intentMapPath?: string
      stableTurns?: number
    }
    /** 自适应 dropThreshold；默认关闭 */
    adaptiveThreshold?: {
      enabled?: boolean
      shortSessionTurns?: number
      giantToolPool?: number
      giantThreshold?: number
      secondOrder?: {
        enabled?: boolean
        rounds?: number
        relaxBelow?: number
        tightenAbove?: number
        relaxedThreshold?: number
        tightenedThreshold?: number
      }
    }
    /** 来源级先验；默认关闭 */
    sourcePrior?: { enabled?: boolean; path?: string; threshold?: number; maxAgeDays?: number }
    /** 缓存命中率分叉（33）：命中率过低允许更激进裁剪；默认关闭 */
    cacheAware?: { enabled?: boolean; minHitRate?: number; windowTurns?: number; aggressiveThreshold?: number }
    /** 瞬态来源在线校验（38）：来源批整体消失达阈值判瞬态；默认关闭 */
    transientSource?: { enabled?: boolean; threshold?: number }
    /** own-layer 用量上报（35）：只读汇总，零行为影响 */
    ownLayer?: { enabled?: boolean; prefixes?: string[] }
    /** 调用级临时令牌；mode 只有 'call' 已实现，'turn'/'ttl' 回退 'call' */
    expiry?: { mode?: string; stableTurns?: number; pendingRetentionTurns?: number }
  }
  gate: { enabled: boolean; limit: number; showInUi: boolean }
  graph?: {
    enabled?: boolean
    dependencies?: GraphDependency[]
    humanPlugins?: string[]
  }
}

type ToolExec = {
  name: string
  agent?: { id: string; ctx: Context }
}

/**
 * 工具服务的观测面。
 *
 * DSH 0.3.0 移除了 `ctx.tools.view()`（v0.5.19 之前的 toggle 靠它取
 * `visible` / `knownNames` / `restrictableNames`，升级后调用即抛
 * `TypeError: ctx.tools.view is not a function`，一路冒泡成
 * `gateway/internal. failed to create session`，前端把会话判为不可用）。
 *
 * 0.3.0 的替代面是 `visible(scope?)` 与 `names(scope?)`：
 *  - `visible(scope)` → Map<name, candidate>，即该 agent 当前**实际可见**的工具
 *  - `names(scope)`  → `{ restrictable, known }`
 *      · `restrictable`：该 agent 从全局/祖先层**继承**、可以被 restrict() 命名的工具
 *      · `known`：`restrictable` ∪ 该 agent 自身注册（own 层），即工具全表
 * `restrict({allow})` 只接受 `restrictable` 里的名字（否则抛 unknown inherited tool），
 * 所以 compile() 的滤除必须用 `restrictable`，诊断展示才用 `known`。
 *
 * 两个方法都标可选：注入器允许同一份插件跑在更老的宿主上，缺哪个就退化为空集，
 * 不能让观测失败连带把工具收窄整个打掉。
 */
type ToolVisibilityNames = { known: Set<string>; restrictable: Set<string> }

type ToolsService = {
  restrict(filter: { allow?: string[]; deny?: string[] }): () => void
  /** 0.3.0+：该 scope 实际可见的工具（name -> candidate） */
  visible?(scope?: unknown): Map<string, unknown>
  /** 0.3.0+：该 scope 的工具名全表与可 restrict 子集 */
  names?(scope?: unknown): ToolVisibilityNames
  /** 模型可见的工具定义投影（name + description + parameters），用于诊断估算 */
  schemas?(scope: unknown): Array<{ name: string; description?: unknown; parameters?: unknown }>
  register(def: unknown): () => void
}

/** 该 agent 可见工具名（0.3.0 的 visible()；缺失时退回 names().known，再缺失返回空集） */
const toolsForScope = (ctx: AppContext, agent: unknown): ToolsService | undefined => {
  // DSH 0.3.0 visible(scope) 返回派生 Map 视图；不是普通 Map 实例，可用 entries 判断。
  // 同一个 Agent 可通过 ctx.tools 按 scope 取值，不要依赖服务包装对象是否相等。
  const views: unknown[] = [ctx]
  for (const obj of views) {
    if (!obj) continue
    try {
      const service = (obj as AppContext).tools
      if (!service) continue
      const visible = service.visible?.(agent)
      if (visible instanceof Map) return service
      if (visible && typeof (visible as { keys?: unknown }).keys === 'function') return service
    } catch { /* 无作用域实现，维持既有兼容路径。 */ }
  }
  return undefined
}

/** 该 agent 可见工具名（0.3.0 的 visible()；缺失时退回 names().known，再缺失返回空集） */
const visibleNamesOf = (ctx: AppContext, agent: unknown): Set<string> => {
  const tools = toolsForScope(ctx, agent)
  if (!tools) return new Set()
  try {
    const map = tools.visible?.(agent)
    if (map instanceof Map) return new Set(map.keys())
    const names = tools.names?.(agent)
    if (names?.known) return new Set(names.known)
  } catch {
    /* 观测失败不影响收窄 */
  }
  return new Set()
}

/** 该 agent 的工具全表（可被 restrict 命名的名字 + 自身注册） */
const knownNamesOf = (ctx: AppContext, agent: unknown): Set<string> => {
  const tools = toolsForScope(ctx, agent)
  if (!tools) return new Set()
  try {
    const names = tools.names?.(agent)
    if (names?.known) return new Set(names.known)
  } catch {
    /* 同上 */
  }
  return visibleNamesOf(ctx, agent)
}

/** 该 agent 可被 restrict({allow}) 命名的继承工具名 */
const restrictableNamesOf = (ctx: AppContext, agent: unknown): Set<string> | undefined => {
  const tools = toolsForScope(ctx, agent)
  if (!tools) return undefined
  try {
    const names = tools.names?.(agent)
    if (names?.restrictable) return new Set(names.restrictable)
  } catch {
    /* 同上 */
  }
  return undefined
}

type AppContext = Context & {
  tools: ToolsService
  agents: { get(id: string): { id: string; ctx: Context } | undefined }
  on(event: string, listener: (...args: any[]) => any): () => void
}

/** 每个 agent 一个开关状态 */
type AgentState = {
  /** 会话级追加（tool_permission scope:"session" 的 on） */
  extra: Set<string>
  /** 会话级禁止（scope:"session" 的 off / policy 的 deny） */
  denied: Set<string>
  /** 会话级默认允许（policy allow），每轮都生效 */
  policyAllow: Set<string>
  /** 会话级默认禁止（policy deny），每轮都生效且压过允许 */
  policyDeny: Set<string>
  /** 本轮临时打开（默认，下一轮自动回收） */
  turnExtra: Set<string>
  /** 本轮临时禁止 */
  turnDenied: Set<string>
  /**
   * 阶段二清理出来的「本轮强制卸载」集合。
   *
   * 单独一个字段而不是塞进 turnDenied，是为了让三件事互不干扰：
   *  - `list` 能单独告诉模型「这些是自动关的，不是我手动关的」（面板同步的数据来源）
   *  - 下一轮重算时整块替换，不会被手工 off/on 污染
   *  - 显式 `action:"on"` 能精准地把某个工具从这里摘掉（用户明确要开就开）
   */
  forceDenied: Set<string>
  /**
   * 调用级临时令牌的请求级 deny（expiry.mode:'call'）。
   * 与 forceDenied 分开持有、分开触发：forceDenied 轮级（runCleanup），
   * expiryDenied 请求级（evaluateExpiry，每次请求组装前重算）；compile 取并集。
   */
  expiryDenied: Set<string>
  /** callId 生命周期队列（expiry）：call 入队、result 出队 */
  expiry: ExpiryState
  /** expiry 队列的增量游标（独立于 logCursor，折叠重写不再喂新 call） */
  expiryCursor: number
  /** 显式 pin（永不自动卸载）：配置 cleanup.protect + 运行期 scope:"session" 的 on */
  pinned: Set<string>
  /**
   * 预测式预热的租约：工具名 → 进入 allow 的轮次。
   * 租期 = cleanup.expiry.stableTurns（默认 2 轮）：到期未调用自动回收，
   * 回收在 pre-step 已有的重算点里做（见 expiry 块），不新造回收路径。
   */
  warmup: Map<string, number>
  /** 本轮租期仍有效的预热工具（compile 直接读它；租期由重算点维护） */
  activeWarmup: Set<string>
  /** 最近调用的滚动窗口（predictWarmup 的 callHistory 输入，cap 128） */
  recentCalls: Array<{ tool: string; turn: number }>
  /**
   * 23. 转移矩阵在线学习：A→B 共现（turn 差 ≤1）会话内增量更新（带 0.9 衰减），
   * 确定性（无随机）—— 预热随会话自我校准。
   */
  transitionCounts: Map<string, Map<string, number>>
  /**
   * 新接入工具（tools/change 冲刷时记录）→ 首次被 cleanup 看见的轮次。
   * 轮次差 ≤ 1 且来源先验 < 0.05 → 直接判 dropped（source-prior），不进打分分母。
   * 值 0 = 已接入但还没被 cleanup 看见过（轮次未知）。
   */
  newlyConnected: Map<string, number>
  /** 最近一轮的清理决定（含 source-prior 合成条目）：诊断归因字段的数据源 */
  lastDecisions?: Array<{ name: string; reason: string; action: 'keep' | 'drop' }>
  /** 15. turn 跳变（fork/重放）：age 打分失真，矩阵脚本单独标记 */
  turnJumped?: boolean
  /** 25. 最近观测死 schema 占比序列（二阶自适应滞回输入） */
  deadRatioHistory?: number[]
  /** 25. 上一轮 plan 的全部决定（二阶校准输入） */
  lastPlanDecisions?: CleanupDecision[]
  /** 每工具调用画像，清理打分用（与 diagnostics 无关，关掉埋点也照常维护） */
  usage: Map<string, { lastUsedTurn?: number; count: number }>
  /** session.log 已处理到的 seq（增量扫描，避免每轮重扫全部事件） */
  logCursor: number
  /** 上次清理发生在哪一轮（每轮只算一次，step 内不重复） */
  lastCleanupTurn?: number
  /** 已结束的轮数（自增，仅用于展示"这是第几轮） */
  turns: number
  /**
   * turn-stopping 去重标记（毫秒时间戳）。
   * agent/status idle 是 turn-stopping 的兜底（reject/异常结束不走 turn-stopping），
   * 正常一轮两个事件都会到达；5s 内的第二次调用视为同一轮的重复，避免 turns 双计。
   */
  lastTurnEndAt?: number
  /** 当前生效的 restrict disposer */
  dispose?: () => void
  /** 上次编译出的 allow 集合（变了才重建，避免无谓的 tools/change 抖动） */
  applied?: string
  /** 最近 applyTo 的 allow 签名序列（尾部最新）—— 缓存命中率统计输入（33） */
  allowSignatures: string[]
  /** 瞬态来源计数（38）：来源前缀 → 整体消失轮数 */
  transientSources: Map<string, number>
  /** 本次编译是否命中 schema token 缓存（诊断 JSONL 的 schemaCacheHit 字段） */
  schemaCacheHit?: boolean
  /** 本轮是否命中宿主压缩事件（43 对账；探测位，默认 false） */
  compactionThisTurn?: boolean
  /** 本轮裁剪模式判定原因（33 观测：stable / insufficient-data / below-threshold） */
  trimReason?: 'stable' | 'insufficient-data' | 'below-threshold'
}

/** 一条被门禁接纳的群消息（FIFO 队列元素） */
type GateItem = {
  /** 稳定标识：同一个 id 重复入队会被判定为重复，不产生第二条 */
  id: string
  /** 谁发的（群成员名 / 会话名），用于 UI 与回执 */
  from: string
  /** 正文 */
  text: string
  /** 入队时间（ms） */
  at: number
  /** 是否由门禁投递（false = 旁路进入 inbox，仅登记用于展示） */
  managed: boolean
}

/** 拒绝回执：队列满时返回给发送方 */
type GateReceipt = {
  at: number
  accepted: boolean
  detail: string
  length: number
  limit: number
}

/** 每个 agent 一条门禁状态（与 states 同构、按 agent 隔离） */
type AgentGate = {
  /** 投递连续失败次数（上限 5，超限丢弃并 warn） */
  retries?: number
  /** 排队中（不含正在处理的那条） */
  queue: GateItem[]
  /** 正在处理的那条（已投递、尚未 turn 结束） */
  current?: GateItem
  /** 已用 id，用于去重 */
  seen: Set<string>
  /** 自增序号，保证 FIFO 与 UI 展示的稳定顺序 */
  seq: number
  /** 回执（发送方/UI 可读，最多保留 20 条） */
  receipts: GateReceipt[]
  /**
   * 旁路消息：没走 `enqueue` 直接进了 inbox 的那些（`agent/inbox/inserted` 后置观测）。
   * 只用于让 UI 看见「这条没进门禁」，**不能拒绝、不能改顺序**。
   */
  bypassed: GateItem[]
  /** 驱动下一轮的定时器（只在投递失败重试时使用，正常路径不需要） */
  timer?: ReturnType<typeof setTimeout>
}

/** 门禁对外的只读视图（面板/其他插件读取） */
export interface GateStatus {
  enabled: boolean
  limit: number
  /** 正在处理的消息 id（无则 null） */
  current: string | null
  /** 正在处理的正文摘要 */
  currentText: string | null
  /** 排队中，按 FIFO 顺序 */
  queued: Array<{ id: string; from: string; text: string; at: number }>
  /** 队列长度 */
  length: number
  /** 最近回执 */
  receipts: GateReceipt[]
  /** 旁路进 inbox、没走门禁的消息（仅观测） */
  bypassed: Array<{ id: string; text: string; at: number }>
}

/**
 * 归一化列表型入参（names / allow / deny）。
 *
 * 宿主 defineTool 在 execute 前严格校验 schema（dsh-tools/lib/index.js:338），
 * 正常路径 names 一定是 string[]；但绕过校验的路径（回放、直调、旧载荷、
 * 某些 transport 把数组序列化成字符串）可能传字符串——而 `targets.push(...names)`
 * 对字符串会按字符展开（'shell' → s,h,e,l,l），精确名永远匹配不上，
 * 表现为「申请了工具但工具集不变」。
 *
 * 字符串先试 JSON.parse（模型/传输最常见的序列化形态），失败再按逗号切。
 */
function normalizeStringList(value: string | string[] | undefined): string[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  if (typeof value !== 'string') return []
  const trimmed = value.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return normalizeStringList(parsed)
    } catch { /* fall through to comma split */ }
  }
  return trimmed.split(',').map((s) => s.trim()).filter((s) => s !== '')
}

/** 一个 group 的模式是否匹配某个工具名（支持精确名 / 前缀 / 通配 agent_teams_） */
function matchesTool(name: string, pattern: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  if (pattern.endsWith('_')) return name.startsWith(pattern)
  if (pattern.startsWith('@')) return name.startsWith(pattern)
  return name === pattern
}

export function apply(ctx: AppContext, config: PluginConfig): void {
  if (!config.enabled) {
    ctx.logger?.info?.('[dsh-tool-toggle] disabled by config')
    return
  }

  const states = new Map<string, AgentState>()
  /**
   * 上下文管理工具（billion-context 的 compress/decompress/search_context/acp_status 等）：
   * 常驻放行的基础设施。宿主经 schemastery 解析后恒有值；测试/精简宿主直传 config 时兜底。
   */
  const CONTEXT_TOOLS: readonly string[] = config.contextTools ?? DEFAULT_CONTEXT_TOOLS

  // 启动时登记内置工具与基础设施角色（幂等；顺序稳定，重复 apply 不重登记、不报错）。
  // 注册表是主程序唯一的工具名单来源，之后新增工具由插件 registerTool() 注入。
  seedBuiltinTools(registry, [...SELF_TOOLS, ...CONTEXT_TOOLS, ...DEFAULT_CORE_CANDIDATES])
  for (const name of SELF_TOOLS) registry.markRoles(name, ['self'])
  // 上下文角色随 config.contextTools 动态收敛：contextTools=[] 时这些工具退回普通口径。
  const currentContext = new Set(CONTEXT_TOOLS)
  for (const name of currentContext) registry.setRoles(name, ['context'])
  for (const entry of registry.list()) {
    if (entry.trait.roles?.includes('context') && !currentContext.has(entry.name)) registry.setRoles(entry.name, [])
  }

  // schema token 增量缓存（LRU 64）：键 allow 签名，值 { tokenEstimate, schemaHash }
  const schemaCache = createSchemaCache()

  // ── 群消息门禁（与 states 并列，互不干扰） ──
  const gates = new Map<string, AgentGate>()
  // gate 配置防御性解析：Config 里该对象缺 .default()，宿主省略整段时直接访问会炸。
  const gateConfig = config.gate ?? { enabled: true, limit: 5, showInUi: true }

  const gateOf = (agentId: string): AgentGate => {
    let gate = gates.get(agentId)
    if (!gate) {
      gate = { queue: [], seen: new Set<string>(), seq: 0, receipts: [], bypassed: [] }
      gates.set(agentId, gate)
    }
    return gate
  }

  const summarize = (text: string): string => {
    const flat = text.replace(/\s+/g, ' ').trim()
    return flat.length <= 60 ? flat : `${flat.slice(0, 60)}…`
  }

  /** 把门禁状态整理成只读视图 */
  const statusOf = (agentId: string): GateStatus => {
    const gate = gates.get(agentId)
    return {
      enabled: gateConfig.enabled,
      limit: gateConfig.limit,
      current: gate?.current?.id ?? null,
      currentText: gate?.current ? summarize(gate.current.text) : null,
      queued: (gate?.queue ?? []).map((item) => ({
        id: item.id,
        from: item.from,
        text: summarize(item.text),
        at: item.at,
      })),
      length: gate?.queue.length ?? 0,
      receipts: (gate?.receipts ?? []).slice(-20),
      bypassed: (gate?.bypassed ?? []).slice(-10).map((item) => ({
        id: item.id,
        text: summarize(item.text),
        at: item.at,
      })),
    }
  }

  /**
   * 投递一条消息，并让它成为**单独的一轮**。
   *
   * 关键：`target` 用 `'next-turn'` 而不是 `'next-step'`。
   * 运行时的 `Inbox.claim(target, turn)` 对 nextStep 取**全部**、对 nextTurn 只取 1 条，
   * 所以 next-turn 才是"处理完一条才接下一条"的机制保证（FIFO 由 append 顺序给出）。
   */
  const deliver = (agentId: string, item: GateItem): boolean => {
    const agent = ctx.agents?.get?.(agentId) as
      | { send?: (message: unknown, target?: string, wakeup?: boolean) => void }
      | undefined
    if (!agent || typeof agent.send !== 'function') return false
    const message = {
      id: item.id,
      role: 'user',
      source: { kind: 'user', origin: 'dsh-tool-toggle:gate' },
      content: [{ type: 'text', text: item.text }],
    }
    try {
      agent.send(message, 'next-turn', true)
      return true
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-tool-toggle] gate deliver failed for ${agentId}: ${String(error)}`)
      return false
    }
  }

  /** 处理下一条：busy 时不动作，保证串行 */
  const pump = (agentId: string): void => {
    if (!gateConfig.enabled) return
    const gate = gateOf(agentId)
    if (gate.current) return
    const next = gate.queue.shift()
    if (!next) return
    gate.current = next
    if (!deliver(agentId, next)) {
      // 投递失败：放回队首（不丢消息），稍后重试；上限 5 次，仍失败则丢弃并留痕，
      // 否则坏消息每 250ms 无限重试、刷屏且永不出队。
      gate.retries = (gate.retries ?? 0) + 1
      gate.queue.unshift(next)
      gate.current = undefined
      if (gate.timer) clearTimeout(gate.timer)
      if (gate.retries > 5) {
        gate.retries = 0
        ctx.logger?.warn?.(`[dsh-tool-toggle] gate delivery failed 5 times, dropping message id=${next.id}`)
        pump(agentId)
        return
      }
      gate.timer = setTimeout(() => {
        gate.timer = undefined
        pump(agentId)
      }, 250)
    }
  }

  /**
   * 收到一个入站群消息。
   *
   * 返回 accepted=false 表示**队列已满、这条没有入队**；调用方必须把它当作拒绝
   * （回执里的 detail 已包含"队列已满、消息未入队"、当前长度与上限）。
   * 已排队的消息顺序不变，也不会被覆盖或合并。
   */
  const enqueue = (
    agentId: string,
    input: { id?: string; from?: string; text: string },
  ): { accepted: boolean; detail: string; length: number; limit: number; position?: number } => {
    const limit = gateConfig.limit
    if (!gateConfig.enabled) {
      const item: GateItem = {
        id: input.id ?? `gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: input.from ?? 'unknown',
        text: input.text,
        at: Date.now(),
        managed: false,
      }
      deliver(agentId, item)
      return { accepted: true, detail: '门禁未启用，直接投递', length: 0, limit }
    }
    const gate = gateOf(agentId)
    const id = input.id ?? `gate-${gate.seq + 1}-${Date.now()}`
    // 去重：同一条消息重复入队不产生第二条（不是丢弃，是同一条只算一次）
    if (gate.seen.has(id) || gate.current?.id === id) {
      return { accepted: true, detail: '该消息已在队列或正在处理（未重复入队）', length: gate.queue.length, limit }
    }
    if (gate.queue.length >= limit) {
      const detail = `队列已满（${gate.queue.length}/${limit}），消息未入队`
      gate.receipts.push({ at: Date.now(), accepted: false, detail, length: gate.queue.length, limit })
      if (gate.receipts.length > 20) gate.receipts.splice(0, gate.receipts.length - 20)
      return { accepted: false, detail, length: gate.queue.length, limit }
    }
    gate.seq += 1
    const item: GateItem = { id, from: input.from ?? 'unknown', text: input.text, at: Date.now(), managed: true }
    gate.seen.add(id)
    gate.queue.push(item)
    pump(agentId)
    const position = gate.current?.id === id ? 0 : gate.queue.findIndex((queued) => queued.id === id) + 1
    return {
      accepted: true,
      detail: gate.current?.id === item.id ? '已入队并立即处理' : `已入队（第 ${position} 位）`,
      length: gate.queue.length,
      limit,
      position,
    }
  }

  /**
   * 一轮**真正结束**：清掉 current 并接下一条。
   *
   * 挂在 `agent/turn-stopping`（serial，语义是"这一轮马上关闭、模型不再欠回复"）——
   * 这是"本轮处理结束"最准确的等价点：此时该轮的 assistant 回复与工具调用都已收口，
   * 再投下一条才不会和上一轮抢同一轮上下文。
   * 另外用 `agent/status` 的 idle 作为兜底（reject/异常结束的轮不会走 turn-stopping）。
   */
  const finishTurn = (agentId: string): void => {
    const gate = gates.get(agentId)
    if (!gate || !gate.current) return
    gate.current = undefined
    pump(agentId)
  }

  ctx.on('agent/turn-stopping', ({ agent }: { agent: { id: string } }) => {
    if (!agent) return
    // 先打标记再收口：endTurnScope 无条件计数，idle 兜底据此去重（5s 内已收口则跳过）
    stateOf(agent.id).lastTurnEndAt = Date.now()
    endTurnScope(agent.id)
    finishTurn(agent.id)
  })

  ctx.on('agent/status', (payload: { agent?: { id: string }; status?: string }) => {
    if (!payload?.agent || payload.status !== 'idle') return
    // 兜底去重：normal 轮 turn-stopping 已收口（5s 内）则 idle 不再重复计数；
    // reject/异常结束没走 turn-stopping，lastTurnEndAt 是旧的或缺失，照常处理。
    const idleState = states.get(payload.agent.id)
    if (idleState?.lastTurnEndAt !== undefined && Date.now() - idleState.lastTurnEndAt < 5000) {
      finishTurn(payload.agent.id)
      return
    }
    endTurnScope(payload.agent.id)
    finishTurn(payload.agent.id)
  })

  /**
   * 43 探测位：宿主压缩事件（候选名逐一试，宿主暴露哪个就命中哪个）。
   * 命中 → 本轮 compactionThisTurn=true，汇总层把前缀失效拆「压缩器导致」。
   * 探测不到时恒 false —— 诚实降级，不冒充任何一方。
   */
  for (const event of ['agent/compact', 'session/compact', 'context/compact', 'agent/compaction', 'session/compaction']) {
    try {
      ctx.on(event, (payload: any) => {
        const agentId = payload?.agent?.id
        if (!agentId) return
        const state = states.get(agentId)
        if (state) state.compactionThisTurn = true
      })
    } catch { /* 宿主不认这个事件名：静默跳过（降级路径） */ }
  }

  /**
   * 39 探测位：会话中断事件（kill/abort/close 候选名）。宿主暴露哪个就命中哪个 ——
   * 命中即清空 inflight 队列（pending/denied），allow 集合保持最后一次成功施加
   * 的状态（fail-open：会话断了但可见性不抖）。探测不到时走降级路径（驻留期兜底）。
   * interruptEventName：第一个注册成功的候选名进诊断 JSONL（让「猜错了」可见，
   * 区别于「没中断」——与任务 48 的漂移检测同一思路）。
   */
  let interruptEventName: string | null = null
  for (const event of ['agent/killed', 'session/interrupted', 'agent/interrupted', 'session/aborted', 'agent/aborted']) {
    try {
      ctx.on(event, (payload: any) => {
        const agentId = payload?.agent?.id
        if (!agentId) return
        try {
          const state = states.get(agentId)
          if (!state) return
          const cleared = clearInflightOnInterrupt({
            pending: state.expiry.pending,
            denied: state.expiryDenied,
          })
          state.expiry.pending = new Map()
          state.expiryDenied.clear()
          void cleared
        } catch { /* fail-open：队列清理失败不影响其余状态 */ }
      })
      if (interruptEventName === null) interruptEventName = event
    } catch { /* 宿主不认这个事件名：静默跳过（降级路径） */ }
  }
  if (interruptEventName === null) {
    try { ctx.logger?.warn?.('dsh-tool-toggle: 中断事件探测未命中任何候选名（降级为驻留期兜底）') } catch { /* 观测失败不影响运行 */ }
  }

  /**
   * 旁路观测：不经门禁直接进 inbox 的消息，登记进 `bypassed`（仅展示）。
   *
   * `agent/inbox/inserted` 是消息**已经进了 inbox 之后**才发的事件（emit，后置），
   * 所以这里只能记录「这条没走门禁」，既不能拒绝、也不能改它在宿主队列里的位置。
   */
  ctx.on('agent/inbox/inserted', (payload: { agent?: { id: string }; message?: unknown }) => {
    if (!gateConfig.enabled || !gateConfig.showInUi) return
    const agentId = payload?.agent?.id
    if (!agentId) return
    const gate = gateOf(agentId)
    const raw = payload?.message as
      | { id?: string; content?: Array<{ type?: string; text?: string }> }
      | undefined
    const id = String(raw?.id ?? '')
    // 门禁自己投递的那条不算旁路
    if (id !== '' && (gate.seen.has(id) || gate.current?.id === id)) return
    const text = Array.isArray(raw?.content)
      ? raw.content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => String(block.text))
          .join(' ')
      : ''
    gate.bypassed.push({
      id: id === '' ? `bypass-${Date.now()}-${gate.bypassed.length}` : id,
      from: 'bypass',
      text,
      at: Date.now(),
      managed: false,
    })
    if (gate.bypassed.length > 10) gate.bypassed.splice(0, gate.bypassed.length - 10)
    if (id !== '') gate.seen.add(id)
  })

  // 对外暴露：面板/其他插件读 `ctx.get('groupGate')`
  if (typeof (ctx as unknown as { provide?: unknown }).provide === 'function') {
    const provideFn = (ctx as unknown as { provide: (name: string, value: unknown) => () => void }).provide
    ;(ctx as unknown as { effect: (fn: () => () => void, label?: string) => void }).effect(
      () => provideFn('groupGate', {
        status: (agentId: string) => statusOf(agentId),
        enqueue,
        limit: () => gateConfig.limit,
        enabled: () => gateConfig.enabled,
      }),
      'dsh-tool-toggle: groupGate service',
    )
  }

  /** 解析 group 名 -> 工具名列表（把模式展开成 knownNames 里实际存在的名字） */
  const expandGroup = (agentId: string, group: string): string[] => {
    const patterns = config.groups[group]
    if (!patterns) return []
    const agent = ctx.agents?.get?.(agentId)
    const known = agent ? knownNamesOf(ctx, agent) : new Set<string>()
    const out: string[] = []
    for (const name of known) {
      if (patterns.some((p) => matchesTool(name, p))) out.push(name)
    }
    return out
  }

  const knownOf = (agentId: string): Set<string> => {
    const agent = ctx.agents?.get?.(agentId)
    const known = agent ? knownNamesOf(ctx, agent) : new Set<string>()
    // 兼容层：旧插件未调用 registerTool 的工具也惰性登记，之后统一走注册表查询。
    for (const name of known) ensureTool(name)
    return known
  }

  /**
   * 把一条条目展开成具体工具名：精确名 / `prefix*` / `prefix_` / `@scope/` / `group:xxx`。
   * 前缀与分组都按「该 agent 已知的工具名」展开，所以写 `dsh_browser_` 能一次命中整组浏览器工具。
   */
  const expandEntries = (agentId: string, entries: Iterable<string>, known: Set<string>): string[] => {
    const out: string[] = []
    for (const entry of entries) {
      if (entry.startsWith('group:')) {
        out.push(...expandGroup(agentId, entry.slice(6)))
      } else if (entry.endsWith('*') || entry.endsWith('_') || entry.startsWith('@')) {
        for (const name of known) if (matchesTool(name, entry)) out.push(name)
      } else {
        out.push(entry)
      }
    }
    return out
  }

  /**
   * 编译一个 agent 当前的放行集合。
   *
   * 优先级：**禁止**（config.defaultDeny / policyDeny / denied / turnDenied）
   *       > **允许**（coreTools / defaultAllow / policyAllow / extra / turnExtra）。
   * 禁止用模式串匹配，所以 `off` 一次就能关掉一组同前缀的工具。
   */
  /**
   * 本安装形态实际放行的核心集（compile 与 runCleanup 共用同一份）。
   * 显式 coreTools 完全尊重；否则按注册表核心候选交集 → 注册表自动补自适应。
   */
  const pickCore = (agentId: string): string[] => {
    const restrictableView = ctx.agents?.get?.(agentId)
    const restrictable: Set<string> | undefined = restrictableView
      ? restrictableNamesOf(ctx, restrictableView)
      : undefined
    const configuredCore = config.coreTools ?? []
    if (configuredCore.length > 0) return configuredCore
    if (!restrictable) return registry.coreCandidates()
    // 运行时校验：宿主已直接提供 read/edit/skill/todo_write 等工具但插件注册表尚未登记角色时，
    // coreCandidates() 为空、autopicks() 也找不到显式条目，导致默认核心集塌缩成只剩 SELF_TOOLS。
    // 这是旧版 "本安装形态没有可自动放行的基础工具" 日志与四个工具无法开关的直接病灶。
    // 把 restrictable 里存在的基础工具补登记核心/自动补角色，再走既有选择链。
    for (const name of DEFAULT_CORE_CANDIDATES) {
      if (restrictable.has(name) && !registry.has(name)) {
        registry.ensure(name)
        registry.markRoles(name, ['core', 'autopick'])
      }
    }
    const corePresent = registry.coreCandidates().filter((name) => restrictable.has(name))
    if (corePresent.length > 0) return corePresent
    const picked = registry.autopicks(restrictable, DEFAULT_AUTOPICK_LIMIT)
    if (picked.length === 0) {
      const coreNames = registry.coreCandidates().join(', ') || '(注册表未登记核心候选)'
      ctx.logger?.warn?.(isPtcSession(agentId)
        ? '[dsh-tool-toggle] 本会话为 PTC 形态：核心候选 ' + coreNames + ' 等程序内绑定工具不进入 tools 服务，本插件只管层注册工具（如 nebula、注入的插件工具）；核心集只保留 SELF_TOOLS'
        : '[dsh-tool-toggle] 本安装形态没有可自动放行的基础工具（注册表候选：' + coreNames + '），默认核心集只保留 SELF_TOOLS；请用 tool_toggle 打开所需分组')
    }
    return picked
  }

  /**
   * PTC 会话判定（ptcAware=auto）：存在「可见但不在 restrictable（继承注册层）里」的工具
   * → 该工具由程序在会话内绑定（PTC 平面），toggle 管不到，只能诚实报告。
   * 原生会话 visible ⊆ restrictable 恒成立（注册都在继承层）→ 零误判。
   * 2026-12-14 二次修正：v0.5.20 用「restrictable ∩ CORE_CANDIDATES = ∅」——实测失效，
   * 宿主在 PTC 会话也把 read/edit/todo_write/skill 注册在 global 层；v0.5.21 用 known
   * （restrictable ∪ own）且 names() 缺失时退化成 visible 自比——恒不命中。
   * 正确判据：visible ⊄ restrictable（只查继承层，不用 own 兜底）。
   */
  const isPtcSession = (agentId: string): boolean => {
    if (config.ptcAware === 'off') return false
    if (config.ptcAware === 'on') return true
    const agent = ctx.agents?.get?.(agentId)
    if (!agent) return false
    const restrictable = restrictableNamesOf(ctx, agent)
    if (!restrictable) return false
    const visible = visibleNamesOf(ctx, agent)
    // 只有真正的工具层（没有 run_code 程序入口）才有可限制的继承工具。
    // PTC 的程序绑定可能是同名投影，不能用名字差集判断它是原生注册层。
    if (!restrictable.has('run_code')) return false
    return [...visible].some((name) => name !== 'run_code' && !restrictable.has(name))
  }

  const compile = (agentId: string, state: AgentState): string[] => {
    const known = knownOf(agentId)
    // 本安装形态实际可以 restrict 的全局工具名（用于滤掉配置里不存在的 core 名字）
    const restrictable = (() => {
      const agentForView = ctx.agents?.get?.(agentId)
      return agentForView ? restrictableNamesOf(ctx, agentForView) : undefined
    })()
    const allow = new Set<string>()
    for (const name of pickCore(agentId)) allow.add(name)
    // 显式配置里可能有本安装形态不存在的名字：restrict() 见到不认识的 global 会抛
    // "names unknown global tools"，applyTo 吞掉后插件零效果。按「不存在」滤掉并 warn。
    if (restrictable) {
      const dropped = [...allow].filter((name) => !restrictable.has(name))
      if (dropped.length > 0) {
        ctx.logger?.warn?.(`[dsh-tool-toggle] core names not present in this install, dropped: ${dropped.join(', ')}`)
        for (const name of dropped) allow.delete(name)
      }
    }
    // 插件自己的开关工具永远放行：否则「关得太多」时模型连 tool_permission 都看不见，
    // 会话就被锁死在收窄后的集合里，再也开不回来。
    for (const name of selfToolNames()) allow.add(name)
    // 上下文管理工具永远放行：它们是压缩链路的基础设施（billion-context 的 nudge 与
    // 后台自动压缩都检查「请求工具面里有没有 compress」）。默认隐藏 → surface=off →
    // 提醒 ARMED-SUPPRESSED、自动压缩失明。清空 config.contextTools 可退回普通对待。
    for (const name of contextToolNames()) allow.add(name)
    const allowEntries = new Set<string>([
      ...(config.defaultAllow ?? DEFAULT_DEV_TOOL_PATTERNS),
      ...state.policyAllow,
      ...state.extra,
      ...state.turnExtra,
    ])
    for (const name of expandEntries(agentId, allowEntries, known)) allow.add(name)
    // 预测式预热：租期仍有效的预热工具与 pinned/explicit 同级参与 allow。
    // 它们不在 turnExtra（那是要轮末回收的临时开关），也不进 forceDenied 豁免集——
    // 豁免在 runCleanup 里做（forceDenied = plan.drop − activeWarmup），
    // 否则 cleanup 会把刚预热进来的工具当死 schema 卸掉。
    for (const name of state.activeWarmup) allow.add(name)
    // 运行期打开的名字也可能不在本安装形态的工具表里（注入器 watchdog 清过工具、
    // 工具尚未重注册的窗口期）：不滤掉的话 restrict() 见到未知 global 直接抛错，
    // applyTo 吞掉后 allow 集合整体失效——连已知的 core/自工具一起看不到，
    // 用户「打开一个还没注册的工具」反而把整个收窄打回原形。全部按 restrictableNames 滤。
    if (restrictable) {
      // ⚠ 此段滤除不得作用于 SELF_TOOLS（v0.5.17 修复的可用性 bug）。
      // SELF_TOOLS 是 own-layer 工具，天然不在 restrictableNames 里，旧实现把它们
      // 当「本安装形态不存在」滤掉 → 模型看不见 tool_permission → 再也开不回来，
      // 等于把自己锁在门外。新增滤除逻辑时先确认：它在 SELF_TOOLS 豁免之后运行吗？
      // 它会覆盖前面的豁免吗？
      // CONTEXT_TOOLS 不豁免此段：它们若真在本安装形态（restrictable 里），上面的
      // 恒放行段已把它们放进 allow；不在（精简宿主/未装 billion-context）时按
      // 「本安装形态不存在」滤掉并 warn，否则 restrict() 见到未知 global 直接抛错，
      // 整个收窄作废。它们只豁免 cleanup/候选/死 schema 分母，不豁免存在性校验。
      const dropped = [...allow].filter(
        (name) => !restrictable.has(name) && !isSelfTool(name),
      )
      if (dropped.length > 0) {
        ctx.logger?.warn?.(`[dsh-tool-toggle] allow names not present in this install, dropped: ${dropped.join(', ')}`)
        for (const name of dropped) allow.delete(name)
      }
    }
    const denyPatterns = [
      ...(config.defaultDeny ?? []),
      ...state.policyDeny,
      ...state.denied,
      ...state.turnDenied,
      ...state.forceDenied,
      // 请求级临时禁止（expiry）：与轮级 forceDenied 取并集，各自触发点独立
      ...state.expiryDenied,
    ]
    for (const name of [...allow]) {
      // SELF_TOOLS 必须绕过 deny（v0.5.18 修复）。
      // 病灶：compile() 前段用 `for (const name of SELF_TOOLS) allow.add(name)` 保住了
      // 开关工具，但这段 deny 循环在它之后运行且不豁免 SELF_TOOLS —— 只要 forceDenied
      // （cleanup 打分）或 expiryDenied 把 tool_permission/tool_toggle 算了进去，
      // 它们就会在 compile() 最后一步被删掉，模型再也开不回来。
      // 实测：turn22 seq3013->3027、turn26 seq3631->3807 两次丢失，中间均无 tp 调用，
      // 且都发生在回合边界（applyTo 重算）时。
      if (isSelfTool(name) || isContextTool(name)) continue
      if (denyPatterns.some((pattern) => matchesTool(name, pattern))) allow.delete(name)
    }
    // schema token 增量缓存：allow 签名命中且 schema 哈希未变 → 跳过逐工具估算。
    // 缓存键零额外成本（签名 applyTo 本来就要算）；哈希保证 schema 内容变化时重算。
    // fail-open：估算/哈希炸了不影响 allow 本身（allow 与缓存是两件事）。
    const allowList = [...allow].sort()
    try {
      const agentForCache = ctx.agents?.get?.(agentId)
      const definitions = agentForCache?.ctx?.tools?.schemas?.(agentForCache) ?? []
      const defList = Array.isArray(definitions) ? definitions : []
      const currentHash = stableSchemaHash(defList)
      const cacheKey = allowList.join('\u0000')
      const cached = schemaCache.get(cacheKey, currentHash)
      if (cached) {
        state.schemaCacheHit = true
      } else {
        state.schemaCacheHit = false
        const allowed = new Set(allowList)
        schemaCache.set(cacheKey, {
          tokenEstimate: estimateToolTokens(
            defList.filter((definition) => allowed.has(String((definition as { name?: unknown })?.name ?? ''))),
          ),
          schemaHash: currentHash,
        })
      }
    } catch {
      state.schemaCacheHit = false
    }
    return allowList
  }

  /** 对一个 agent 应用（或更新）restrict */
  const applyTo = (agentId: string): void => {
    const state = states.get(agentId)
    if (!state) return
    const allow = compile(agentId, state)
    const signature = allow.join('\u0000')
    if (state.applied === signature) return
    state.dispose?.()
    state.dispose = undefined
    const agent = ctx.agents?.get?.(agentId)
    if (!agent) return
    try {
      state.dispose = agent.ctx.tools.restrict({ allow })
      state.applied = signature
      // 33：签名历史（尾部最新，cap 64）—— 缓存命中率统计输入，只记成功施加
      state.allowSignatures.push(signature)
      if (state.allowSignatures.length > 64) {
        state.allowSignatures.splice(0, state.allowSignatures.length - 64)
      }
    } catch (error) {
      // 17. restrict 抛错（allow 含宿主不认识的继承工具名）→ 整块 allow 失效。
      // 可见化：把「插件装着但零效果」的根因变成可 grep 的日志（allow 全名单）。
      ctx.logger?.warn?.(
        '[dsh-tool-toggle] restrict failed for ' + agentId + ' — allow 全部失效: ' +
        allow.join(',') + ' — ' + String(error),
      )
    }
  }

  const stateOf = (agentId: string): AgentState => {
    let state = states.get(agentId)
    if (!state) {
      state = {
        extra: new Set<string>(),
        denied: new Set<string>(),
        policyAllow: new Set<string>(),
        policyDeny: new Set<string>(),
        turnExtra: new Set<string>(),
        turnDenied: new Set<string>(),
        forceDenied: new Set<string>(),
        expiryDenied: new Set<string>(),
        expiry: createExpiryState(),
        /** 初值 -1：宿主 seq 从 1 起时等价于「还没消费过」；若宿主改成从 0 起，seq=0 也不会被静默跳过 */
        expiryCursor: -1,
        pinned: new Set<string>(config.cleanup?.protect ?? DEFAULT_DEV_TOOL_PATTERNS),
        warmup: new Map<string, number>(),
        activeWarmup: new Set<string>(),
        recentCalls: [],
        transitionCounts: new Map<string, Map<string, number>>(),
        newlyConnected: new Map<string, number>(),
        allowSignatures: [] as string[],
        transientSources: new Map<string, number>(),
        usage: new Map<string, { lastUsedTurn?: number; count: number }>(),
        /** 同上：cursor 的语义是「已消费到的最大 seq」，起点 -1 才与 seq>cursor 的增量判定自洽 */
        logCursor: -1,
        turns: 0,
      }
      states.set(agentId, state)
    }
    return state
  }

  // ── known → allow 同步：会话中途接入的工具必须能注入 ───────────────────
  //
  // 病灶：`compile()` 用 `knownOf()`（宿主 `view().knownNames`，现场并集、无缓存）
  // 算 allow，但 `restrict({ allow })` 一旦施加就是**快照** —— 之后注册的工具
  // （典型：MCP 在会话中途连上，一次性接入几十个）不在旧 allow 里，
  // `layers.every(layer => layer.admits(name))` 为假，于是**永久不可见**：
  // 面板能看见、模型永远拿不到。这比「面板开着但没注入」更隐蔽。
  //
  // 宿主 `tools/change` 是零参数 emit（dsh-tools/lib/index.js:411），拿不到是哪个
  // 会话，所以这里只合并、不猜测：
  //   一批事件 → 一次微任务冲刷 → 每个活跃会话一次 `view()`。
  // `applyTo` 里的 `allow.join('\u0000')` 签名仍作第二道闸：allow 真的变了才重建，
  // 所以 43 个工具批量接入的长尾是 N 次 view() + 1 次 restrict()，不是 43N。
  //
  // 注意 `counters.viewCalls` 只统计本函数内部调用的 `view()`（经 applyTo）；
  // 测试或 diagnostics 自己读 `view()` 不计入，否则「43 → 1」的证据会漂。
  // `dirtyReplays` 与 `syncingEvents` 用来区分两类补跑，避免把「自激」当「真实事件」的证据：
  //  - restrict() 自己引发的 emit 一次一个，所以 真实窗口内事件数 = syncingEvents − 重建次数
  const knownSync = {
    changeEvents: 0,
    flushes: 0,
    viewCalls: 0,
    rebuilt: 0,
    dirtyReplays: 0,
    syncingEvents: 0,
    removedSyncs: 0,
  }
  let flushScheduled = false
  let syncing = false
  let pendingDirty = false

  const syncKnownToAllow = (agentId: string): void => {
    knownSync.viewCalls += 1
    const state = states.get(agentId)
    if (!state) return
    // 13. 撤下事件：known 里消失的工具立即从 allow 删除（不等下一轮 cleanup），
    // 消除「面板关了、schema 里还在」的微任务窗口。extra（会话级）与 turnExtra（本轮）都清。
    try {
      const knownNow = knownOf(agentId)
      const removed = (state.applied ?? '').split('\u0000').filter((name) => name !== '' && !knownNow.has(name) && !isSelfTool(name))
      for (const name of removed) {
        // 修 3（2026-12-19）：会话级 extra 不再随工具临时消失而清除。
        // 病灶：注入器 watchdog 重注册/卸载窗口里工具从 known 短暂消失，
        // sync 把「会话追加」一起删掉 —— 用户 scope=session 的显式意图
        // （如 on dsh_bus_reply scope=session）被 transient churn 吞掉，
        // 工具再也进不了可见面（实测：delegate 会话 reply 全部未投递）。
        // 会话级 extra 由 compile() 按 restrictable 自动滤除（真不存在时
        // 不会进 allow，也不会抛 unknown global），重新注册后自动恢复；
        // 回收只留给显式 reset。turn 级（本轮临时）仍按原语义清除。
        state.turnExtra.delete(name)
      }
      // 38：来源在线校验 —— 该批整体消失，给来源前缀累计消失计数（同来源同轮只计一次）
      if (removed.length > 0 && cleanupConfig.transientSource?.enabled === true) {
        markSourcesRemoved(removed, state.transientSources)
      }
      if (removed.length > 0) {
        knownSync.removedSyncs += 1
        ctx.logger?.info?.('dsh-tool-toggle: tools removed at sync names=' + removed.join(','))
      }
    } catch { /* 观测失败不影响同步本身 */ }
    // 新接入工具（known 里出现、上次 applied allow 里没有的）→ 记进 newlyConnected，
    // cleanup 首次看见时分配轮次；来源先验判死只对「差 ≤1 轮的新接入」生效。
    try {
      const known = knownOf(agentId)
      const previous = state.applied ? state.applied.split('\u0000') : []
      for (const name of known) {
        if (isSelfTool(name) || previous.includes(name)) continue
        if (!state.newlyConnected.has(name)) state.newlyConnected.set(name, 0)
      }
    } catch { /* 观测失败不影响同步本身 */ }
    const before = state.applied
    syncing = true
    try {
      applyTo(agentId)
    } finally {
      syncing = false
    }
    if (state.applied !== before) knownSync.rebuilt += 1
  }

  const scheduleKnownSync = (): void => {
    if (flushScheduled) return
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      knownSync.flushes += 1
      for (const agentId of [...states.keys()]) {
        if (!ctx.agents?.get?.(agentId)) continue
        syncKnownToAllow(agentId)
      }
      // 冲刷期间到来的事件（含 restrict() 自身引发的那一次）不丢弃，补一轮：
      // 自激那轮 allow 不变、rebuilt 不增，最多多一次空转；真实事件不会被吞掉。
      if (pendingDirty) {
        pendingDirty = false
        knownSync.dirtyReplays += 1
        scheduleKnownSync()
      }
    })
  }

  ctx.on('tools/change', () => {
    knownSync.changeEvents += 1
    if (syncing) {
      // 自己 restrict() 引发的（layers.effect → emit）：记账但不排新冲刷。
      // 期间可能混有别的插件注册工具引发的真实事件 —— 它们在补跑里都会被覆盖，
      // 这里只记账，区分口径见 knownSync.syncingEvents 的注释。
      knownSync.syncingEvents += 1
      pendingDirty = true
      return
    }
    scheduleKnownSync()
  })

  if (typeof (ctx as unknown as { provide?: unknown }).provide === 'function') {
    ;(ctx as unknown as { provide: (name: string, value: unknown) => () => void }).provide('toolToggleStats', {
      knownSync: () => ({
        ...knownSync,
        // 冲刷窗口内「不是我们自己 restrict() 引发」的事件数：H4 用它证明补跑确实由真实事件触发
        realEventsDuringSync: Math.max(0, knownSync.syncingEvents - knownSync.rebuilt),
      }),
    })
  }

  /**
   * 一轮结束：把**临时打开/临时禁止**回收，下一轮回到会话默认。
   *
   * 这是 `tool_permission`「每轮默认工具」的实现点：临时操作只活一轮，
   * 不需要谁记得手动关回去，也不会把上一轮的放行带到下一轮。
   */
  const endTurnScope = (agentId: string): void => {
    const state = states.get(agentId)
    if (!state) return
    // 修 2（2026-12-12）：turns 无条件自增，不再被 turnScoped 短路。
    // 病灶：turnScoped:false 时原实现直接 return，state.turns 永不增长，
    // 依赖它的轮次解析与兜底逻辑一起失效（见 resolveTurn 的修 1 注释）。
    state.turns += 1
    if (config.turnScoped === false) return
    if (state.turnExtra.size === 0 && state.turnDenied.size === 0) return
    state.turnExtra.clear()
    state.turnDenied.clear()
    applyTo(agentId)
  }

  // ── 诊断埋点（阶段一）：先量化，不动行为 ─────────────────────────────
  //
  // 关闭时这里只算一个布尔：不注册监听、不读 schema、不碰文件。
  // 打开后每个 step 记一行：谁进了请求、各自多少 token、本会话谁被调用过。
  const diagConfig = config.diagnostics ?? { enabled: false, path: 'diagnostics/tool-usage.jsonl' }
  const diagnosticsOn = diagConfig.enabled === true || process.env.DSH_TOOL_TOGGLE_DIAG === '1'
  const diagnosticsPath = resolve(diagConfig.path || 'diagnostics/tool-usage.jsonl')
  const diagnostics = diagnosticsOn
    ? createDiagnostics({
        path: diagnosticsPath,
        warn: (message: string) => ctx.logger?.warn?.(`[dsh-tool-toggle] ${message}`),
      })
    : undefined

  if (diagnostics) ctx.logger?.info?.(`[dsh-tool-toggle] 诊断埋点开启：${diagnosticsPath}`)

  /** 每会话的调用画像（只服务诊断，关掉埋点后不再增长） */
  type UsageState = {
    /** 观察到的最多用户消息数（= 轮次，单调不减） */
    turn: number
    /** 已计入过的 tool-call id，避免同一调用在多步之间重复计数 */
    seenCalls: Set<string>
    /** 每工具累计调用次数 */
    calls: Map<string, number>
    /** 本会话累计调用次数 */
    total: number
  }
  const usages = new Map<string, UsageState>()

  const usageOf = (agentId: string): UsageState => {
    let usage = usages.get(agentId)
    if (!usage) {
      usage = { turn: 0, seenCalls: new Set<string>(), calls: new Map<string, number>(), total: 0 }
      usages.set(agentId, usage)
    }
    return usage
  }

  /** 取最后一条用户消息的纯文本（只用于长度与哈希，不落原文） */
  const lastUserText = (messages: unknown): string => {
    const list = Array.isArray(messages) ? messages : []
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index] as { role?: string; content?: unknown }
      if (!message || message.role !== 'user') continue
      if (typeof message.content === 'string') return message.content
      if (Array.isArray(message.content)) {
        return message.content
          .map((part) => {
            const block = part as { type?: string; text?: string }
            return block && block.type === 'text' ? block.text ?? '' : ''
          })
          .join('')
      }
      return ''
    }
    return ''
  }

  /** 最后一条用户消息的下标（本轮起点；没有则 0） */
  const lastUserIndex = (messages: unknown): number => {
    const list = Array.isArray(messages) ? messages : []
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if ((list[index] as { role?: string })?.role === 'user') return index
    }
    return 0
  }

  /** 统计一条转录里的用户消息数与 assistant 的 tool-call 块 */
  const collectCalls = (
    messages: unknown,
    fromIndex: number,
  ): Array<{ id: string; name: string }> => {
    const list = Array.isArray(messages) ? messages : []
    const calls: Array<{ id: string; name: string }> = []
    for (let index = Math.max(0, fromIndex); index < list.length; index += 1) {
      const content = (list[index] as { content?: unknown })?.content
      if (!Array.isArray(content)) continue
      for (const part of content) {
        const block = part as { type?: string; id?: unknown; name?: unknown }
        if (!block || block.type !== 'tool-call') continue
        if (typeof block.name !== 'string' || block.name === '') continue
        const id = typeof block.id === 'string' && block.id !== '' ? block.id : `${block.name}#${index}`
        calls.push({ id, name: block.name })
      }
    }
    return calls
  }

  /**
   * 记一步：在工具定义组装完成、请求发出之前落一条 JSONL。
   *
   * 口径（两个都经真实会话探针校正过，见 diagnostics/ 的探针记录）：
   *  - `enabledTools` 取宿主 `tools.schemas(agent)` —— 模型可见投影
   *    （`dsh-tools/lib/index.js` 的 `schemas(scope, toolSet)` → `definitions().map(projectToolSchema)`），
   *    与请求同源，不是插件自己猜的集合。
   *  - **调用记录不能读 `payload.messages`**：实测宿主在 `agent/pre-step` 投递的 messages
   *    以及 `await next()` 返回的 decision.messages 恒为空数组（186 工具的真实会话连跑 35 步全为 0）。
   *    完整转录挂在 `agent.session.derived`（形如 `{role, content:[{type:'tool-call',id,name,...}]}`），
   *    这里优先读它，payload.messages 只作兜底。
   */
  const recordStep = (agentId: string, payload: any, schemaCacheHit = false): void => {
    if (!diagnostics) return
    const usage = usageOf(agentId)
    const agent = payload?.agent
    const messages = agent?.session?.derived ?? payload?.messages
    const list = Array.isArray(messages) ? messages : []

    let userMessages = 0
    for (const message of list) {
      if ((message as { role?: string })?.role === 'user') userMessages += 1
    }
    // 宿主给的 payload.turn 优先（它与阶段二清理用同一个轮次基准，避免两处口径错位）；
    // 老宿主/测试载荷没有该字段时退回「用户消息计数」。
    const hostTurn = typeof payload?.turn === 'number' ? payload.turn : 0
    usage.turn = hostTurn > 0 ? hostTurn : Math.max(usage.turn, userMessages) || Math.max(1, usage.turn)

    const from = lastUserIndex(messages)
    const calls = collectCalls(messages, from)
    for (const call of calls) {
      if (usage.seenCalls.has(call.id)) continue
      usage.seenCalls.add(call.id)
      usage.calls.set(call.name, (usage.calls.get(call.name) ?? 0) + 1)
      usage.total += 1
    }
    const calledThisTurn: string[] = []
    for (const call of calls) {
      if (!calledThisTurn.includes(call.name)) calledThisTurn.push(call.name)
    }

    // 死 schema 的分母不含基础设施工具（SELF_TOOLS + CONTEXT_TOOLS）：它们是常驻设施，
    // 模型「没调用」是设计使然，算进去只会把 5% 阈值往坏处推、也掩盖真实死重。
    const schemas = agent?.ctx?.tools?.schemas?.(agent) ?? []
    const enabledTools = (Array.isArray(schemas) ? schemas : [])
      .filter(
        (definition: { name?: string }) =>
          !isSelfTool(String(definition?.name ?? '')) &&
          !isContextTool(String(definition?.name ?? '')),
      )
      .map(tokensOfDefinition)
      .sort((left, right) => right.estimatedDefinitionTokens - left.estimatedDefinitionTokens)
    const totalTokens = enabledTools.reduce(
      (sum, entry) => sum + entry.estimatedDefinitionTokens,
      0,
    )

    const query = lastUserText(messages)
    diagnostics.record({
      sessionId: agentId,
      turn: usage.turn,
      step: typeof payload?.step === 'number' ? payload.step : undefined,
      queryLen: query.length,
      queryHash: createHash('sha256').update(query).digest('hex').slice(0, 16),
      enabledTools,
      toolDefinitionTokens: totalTokens,
      calledThisTurn,
      callCountTotal: usage.total,
      callCounts: Object.fromEntries(usage.calls),
      schemaCacheHit: schemaCacheHit === true,
      // 37：token 估算来源探测位 —— 宿主 schema 至今不带 token 数，只能标 estimate；
      // 宿主哪天自带了，这里换成 'host'（真实数，估算链路降级为交叉核对）。
      tokenSource: 'estimate',
      // 43：压缩事件探测位 —— 命中宿主压缩事件时 true；未探测恒 false（诚实降级）
      compactionThisTurn: states.get(agentId)?.compactionThisTurn === true,
      // 33 观测补强：本轮裁剪判定原因（stable / insufficient-data / below-threshold）
      cacheTrimReason: states.get(agentId)?.trimReason,
      // 39 观测补强：探测命中的中断事件名；null = 宿主不认任何候选名（诚实降级）
      interruptEventProbed: interruptEventName,
      schemaVersion: SCHEMA_VERSION,
      // D3 fail-open：decision 生成失败不影响旧字段写入（JSONL 照常落盘）
      ...((() => {
        try {
          const lastDecisions = states.get(agentId)?.lastDecisions
          const decision = lastDecisions
            ? {
                decision: {
                  kept: lastDecisions.filter((entry) => entry.action === 'keep').map((entry) => ({ tool: entry.name, reason: entry.reason })),
                  dropped: lastDecisions.filter((entry) => entry.action === 'drop').map((entry) => ({ tool: entry.name, reason: entry.reason })),
                },
              }
            : {}
          return decision
        } catch {
          return {}
        }
      })() as Partial<ToolUsageRecord>),
    })
  }

  // 关闭时不注册任何监听：这是「零额外开销」的实现点（不是靠 recordStep 里早退）
  /**
   * 读本会话的「调用画像」：已回的调用次数、未回的工具（且仍在驻留期内）、本会话用过的
   * 工具链、最后一条用户消息。
   *
   * 数据源是 `session.log`（`tool/call` 事件自带 `{turn, step, callId, name}`），
   * 而**不是** `session.derived`：derived 是折叠后的消息视图，长会话会窗口化，
   * 早期调用会被裁掉 → 把「用过但已出窗」的工具误判成死 schema。log 是全量事件流，
   * 且 turn 字段与 `agent/pre-step` 的 payload.turn 同源。
   *
   * 纯计算全部在 `history.ts`（同输入同输出，可以单测）；这里只负责读 log、维护游标、
   * 打降级告警 —— 一旦把「判过期、数调用」嵌进闭包，就只能靠装配后的整链测试去碰。
   */
  const readHistory = (agent: any, state: AgentState, turn: number) => {
    const log: any[] = Array.isArray(agent?.session?.log) ? agent.session.log : []

    // 交叉校验（防御性）：`session.log` 在 dsh-session 里是 append-only 的私有数组
    //（`Session.log = []`，只有 push，见 dsh-session/lib/index.js:1401 与 1489），
    // 所以正常情况下 `log.length - 1 >= state.logCursor` 恒成立。若某天宿主换成
    // 定长缓冲/裁剪，cursor 会大于尾部 seq —— 这时 pending 会漏扫「已发出未回」的调用，
    // 必须打 warn 并回退 cursor，让下一轮从真实尾部重新累计。
    const lastSeq = log.length > 0 ? Number(log[log.length - 1]?.seq ?? 0) : 0
    if (state.logCursor > 0 && lastSeq < state.logCursor) {
      ctx.logger?.warn?.(
        `dsh-tool-toggle: session.log shrank (cursor=${state.logCursor} tail=${lastSeq}), `
          + 'assuming a trimmed buffer; resetting cursor and rescanning',
      )
      state.logCursor = 0
    }

    const history = collectHistory(log, {
      turn,
      pendingExpiryTurns: cleanupConfig.pendingExpiryTurns ?? 2,
      cursor: state.logCursor,
      usage: state.usage,
    })
    // 增量游标：只增不减，避免重扫时重复累加 count。
    state.logCursor = Math.max(state.logCursor, history.cursor)

    // expiry 队列：独立游标，只喂比它新的 call/result（折叠重写会再落一条 result，
    // 第二份由 expiryDequeue 里的 done 集合识别为 rewrite，不延长驻留）
    for (const event of log) {
      const seq = Number(event?.seq ?? 0)
      if (!Number.isFinite(seq) || seq <= state.expiryCursor) continue
      const data = event?.data ?? {}
      if (event.type === 'tool/call') {
        expiryEnqueue(state.expiry, { callId: data.callId, name: data.name, turn: data.turn })
        // 预测式预热的调用窗口（cap 128）：A→B 共现只需要 ±1 轮内的邻居，
        // 128 条足够覆盖几十个工具的活跃期，再多只是白扫。
        const callName = String(data.name ?? '')
        const callTurn = Number(data.turn ?? 0)
        if (callName !== '' && Number.isFinite(callTurn)) {
          state.recentCalls.push({ tool: callName, turn: callTurn })
          if (state.recentCalls.length > 128) state.recentCalls.shift()
        }
      } else if (event.type === 'tool/result') {
        const message = data?.message ?? {}
        const callId = String(message.toolCallId ?? message.source?.callId ?? data.callId ?? '')
        if (callId !== '') expiryDequeue(state.expiry, callId, seq)
      }
    }
    state.expiryCursor = log.length > 0 ? Math.max(state.expiryCursor, Number(log[log.length - 1]?.seq ?? 0)) : state.expiryCursor
    return history
  }
  /**
   * 本轮宿主 turn 的唯一解析点：宿主给了就用，没给（诊断/测试路径）才用「已结束轮数 + 1」补齐。
   * `state.turns` 由 `endTurnScope`（agent/turn-stopping）推进，与 `agent/pre-step` 的
   * `payload.turn` 同一套编号。清理与 expiry 两个消费点必须共用这一处 —— 否则一方改了
   * 取法、另一方忘改，就会出现「清理按 turn 6 算、expiry 按 turn 5 算」这类只差一轮的错位，
   * 而这种错位在日志里看起来完全正常（两边都不报错，只是判定的年龄差 1）。
   */
  const resolveTurn = (state: AgentState, payload: any): number => {
    const hostTurn = typeof payload?.turn === 'number' ? payload.turn : 0
    // 15. 跳变检测：宿主给的 turn 比上次清理轮跳了 >1（fork/重放/宿主重编号），
    // age = currentTurn - lastUsedTurn 失真 —— 矩阵脚本据此单独标记，避免静默污染数字。
    if (hostTurn > 0 && state.lastCleanupTurn !== undefined && hostTurn > state.lastCleanupTurn + 1) {
      state.turnJumped = true
      ctx.logger?.warn?.('dsh-tool-toggle: turn jump detected lastCleanup=' + state.lastCleanupTurn + ' current=' + hostTurn + '; age-based scoring unreliable this round')
    }
    // 修 1（2026-12-12）：宿主给了真实 turn 就用它（正常路径，绝大多数情况）。
    if (hostTurn > 0) return hostTurn
    // 兜底分支（payload 缺 turn 的旧/异常形态）：不再用 state.turns。
    // 病灶：state.turns 只在 endTurnScope 里自增，而 turnScoped:false 时该函数
    // 直接 return —— 兜底恒返回 1，runCleanup 的 lastCleanupTurn 去重从第 2 轮起
    // 永远命中，cleanup 彻底失效。
    // 兜底值必须在一轮内稳定（同一轮多个 step 拿到同一个值），否则去重失效、每步
    // 重算、工具集抖动。因此取「上次 cleanup 轮次 + 1」，只读不写。
    const fallback = (state.lastCleanupTurn ?? 0) + 1
    return fallback
  }

  /**
   * 每轮强制清理：在**工具定义组装前**把该卸的工具算出来写进 `forceDenied`。
   *
   * 不询问模型 —— 让模型自己决定关（MemTool 的 0–60%）不可靠。
   * 纯计算全部在 `cleanup.ts`（同输入同输出），这里只负责取数据、写状态、同步面板。
   */
  const runCleanup = (agentId: string, payload: any): void => {
    const state = stateOf(agentId)
    const agent = ctx.agents?.get?.(agentId)
    if (!agent) return
    const turn = resolveTurn(state, payload)
    if (state.lastCleanupTurn === turn) return // 同一轮只算一次
    const history = readHistory(agent, state, turn)
    state.lastCleanupTurn = turn
    // 过期必须可见：工具因为「结果永远没回来」而被撤掉 inflight 保护，
    // 如果不打日志，事后没人能从 `released=…` 里看出这次清理把一个在飞调用当死工具卸了。
    if (history.expired.length > 0) {
      const expiredNames = [...new Set(history.expired.map((entry) => entry.name))].join(',')
      ctx.logger?.info?.(
        `dsh-tool-toggle: inflight expired turn=${turn} count=${history.expired.length} names=${expiredNames}`,
      )
    }

    const known = knownOf(agentId)
    const descriptionOf = new Map<string, string>()
    try {
      const schemas = agent?.ctx?.tools?.schemas?.(agent)
      if (Array.isArray(schemas)) {
        for (const definition of schemas) {
          const name = String(definition?.name ?? '')
          if (name) descriptionOf.set(name, String(definition?.description ?? ''))
        }
      }
    } catch (error) {
      // 拿不到描述就按「只有名字」打分：fail-open 继续，但降级必须可见 ——
      // 没有描述时 lexical 只剩工具名可匹配，清理会偏激进，静默降级没人会发现。
      ctx.logger?.warn?.(
        `dsh-tool-toggle: schemas() failed in cleanup, falling back to name-only matching: ${String(error)}`,
      )
    }

    // 基础设施工具（开关工具 + 上下文管理工具）不是「会话工具」：不进候选，否则它们会以
    // 0 分进 forceDenied —— allow 里仍永远放行，所以只污染展示与指标（compress 这类若被
    // 卸掉，billion-context 的压缩提醒/自动压缩会重新失明）。
    const names = [...known].filter((name) => !isSelfTool(name) && !isContextTool(name))
    // 「模型本轮明确点名」的廉价近似：query 里出现完整工具名或它的短名。
    // 阶段五会把这里换成 detectExplicitToolIntent(reply, catalog) 的严格判定。
    const lowered = history.query.toLowerCase()
    const explicit = names.filter((name) => {
      if (!name) return false
      const short = name.split('.').pop() ?? name
      return lowered.includes(name.toLowerCase()) || (short.length >= 4 && lowered.includes(short.toLowerCase()))
    })

    // 自适应阈值（默认关闭）：短会话 0.5 / 巨会话 giantThreshold；关闭时恒返回配置值
    const adaptive = cleanupConfig.adaptiveThreshold
    // 25. 二阶校准输入：上一轮 plan 的观测死 schema 占比（非 core 判死 / 非 core 全集）——
    // 用上一轮：本轮阈值必须先于 plan 决定（滞回闭环跨轮生效）
    let observedDeadRatio: number | undefined
    let recentDeadRatios: number[] | undefined
    if (adaptive?.enabled === true && adaptive?.secondOrder?.enabled !== false && state.lastPlanDecisions) {
      const coreNow = pickCore(agentId)
      const nonCore = state.lastPlanDecisions.filter((d) => !coreNow.includes(d.name))
      observedDeadRatio = nonCore.length > 0 ? nonCore.filter((d) => d.action === 'drop').length / nonCore.length : 0
      state.deadRatioHistory = [...(state.deadRatioHistory ?? []), observedDeadRatio].slice(-10)
      recentDeadRatios = state.deadRatioHistory
    }
    let dropThreshold = adaptive?.enabled === true
      ? resolveThreshold(
          { ...adaptive, dropThreshold: cleanupConfig.dropThreshold },
          turn,
          known.size,
          observedDeadRatio,
          recentDeadRatios,
        )
      : cleanupConfig.dropThreshold
    // 33：缓存命中率分叉 —— 命中率（allow 签名相邻不变占比）过低时允许更激进裁剪。
    // fail-open：数据不足（<2 条签名）resolveTrimMode 走稳定模式，阈值原样。
    // always 算（resolveTrimMode 内部判 enabled）：判定原因进诊断 JSONL，
    // 让面板区分「没触发」和「触发了但没省」。
    try {
      const hitRate = computeCacheHitRate(state.allowSignatures, cleanupConfig.cacheAware?.windowTurns ?? 10)
      const trim = resolveTrimMode(cleanupConfig.cacheAware ?? {}, hitRate, dropThreshold)
      dropThreshold = trim.dropThreshold
      state.trimReason = trim.reason
    } catch { /* fail-open：命中率统计失败保持上一轮判定，阈值原样 */ }

    // 来源级先验（cleanup.sourcePrior，默认关闭）：新接入 + 来源调用率低 → 直接判 dropped。
    // priors 文件缺失/损坏/超龄 → loadPriorsOnce 返回 undefined → 整段跳过（fail-open 回退打分）。
    let sourcePriors: SourcePriors | undefined
    if (cleanupConfig.sourcePrior?.enabled === true) {
      try {
        // priorPath（任务书配置名）与 path（既有名）都认；type 联合已声明
        const priorCfg = cleanupConfig.sourcePrior as { path?: string; priorPath?: string }
        sourcePriorsCache = loadSourcePriors({
          ...priorCfg,
          path: priorCfg.priorPath ?? priorCfg.path,
        })
        sourcePriors = sourcePriorsCache
      } catch {
        sourcePriors = undefined
      }
    }
    // 新接入工具的轮次落定：cleanup 首次看见 = 接入轮；「差 ≤1」才够格先验判死。
    for (const [name, seenTurn] of state.newlyConnected) {
      if (seenTurn === 0) state.newlyConnected.set(name, turn)
    }
    const appliedNow = state.applied ? state.applied.split('\u0000') : []
    // pin 是「永不自动卸载」，也要挡住 source-prior / transient 这两条自动判死支路。
    // 只靠 appliedNow 不够：显式 protect 的工具可能本来就未打开；默认 dev_* 则由
    // defaultAllow 打开，两道保护相互独立。
    const pinnedForCleanup = new Set<string>([
      ...state.pinned,
      ...expandEntries(agentId, new Set(cleanupConfig.protect ?? DEFAULT_DEV_TOOL_PATTERNS), known),
    ])
    const sourceDropped = new Set<string>()
    if (sourcePriors) {
      const priorThreshold = Math.max(0, Number(cleanupConfig.sourcePrior?.threshold ?? 0.05) || 0)
      for (const name of names) {
        const seenTurn = state.newlyConnected.get(name)
        if (seenTurn === undefined || seenTurn === 0 || turn - seenTurn > 1) continue
        const prior = sourcePriorOf(name, sourcePriors)
        if (prior === undefined || prior >= priorThreshold) continue
        // pin 永不自动卸载；「已在 allow」同样优先于先验（S4 幂等）。
        if (pinnedForCleanup.has(name)) continue
        if (appliedNow.includes(name)) continue
        sourceDropped.add(name)
      }
    }
    // 38：瞬态来源在线校验 —— 来源批整体消失达阈值后，下批同来源接入直接判 dropped
    // （reason="transient-source"），不等离线先验。只对本轮新接入的工具生效。
    const transientNames = new Set<string>()
    if (cleanupConfig.transientSource?.enabled === true) {
      const threshold = Math.max(1, Number(cleanupConfig.transientSource.threshold ?? 2) || 2)
      const fresh = names.filter((name) => !appliedNow.includes(name) && !pinnedForCleanup.has(name))
      const transient = transientDrops(fresh, state.transientSources, threshold)
      for (const name of transient.dropped) {
        sourceDropped.add(name)
        transientNames.add(name)
      }
    }

    // 在用口径对齐（任务 6）：expiry 队列里 active callId 对应的工具与 history.pending
    // 取并集喂 planCleanup —— 「结果未回」由 callId 生命周期表达的调用同样受 inflight 保护，
    // 不再因 history 窗口裁剪而漏保护（两者本就是同一件事的两个来源）。
    // 23. 转移矩阵在线学习：A→B 共现（turn 差 ≤1），0.9 衰减，确定性
    try {
      const decayed = new Map<string, Map<string, number>>()
      for (const [from, inner] of state.transitionCounts) {
        const target = new Map<string, number>()
        for (const [to, count] of inner) target.set(to, Math.max(0, Math.round(count * 0.9)))
        decayed.set(from, target)
      }
      state.transitionCounts = decayed
      const calls = state.recentCalls
      for (let i = 0; i < calls.length; i += 1) {
        const left = calls[i]
        if (!left?.tool) continue
        for (let j = 0; j < calls.length; j += 1) {
          if (i === j) continue
          const right = calls[j]
          if (!right?.tool || right.tool === left.tool) continue
          if (Math.abs(right.turn - left.turn) > 1) continue
          const inner = state.transitionCounts.get(left.tool) ?? new Map<string, number>()
          inner.set(right.tool, (inner.get(right.tool) ?? 0) + 1)
          state.transitionCounts.set(left.tool, inner)
        }
      }
    } catch { /* 在线学习失败不影响清理 */ }

    const expiryActive = [...new Set([...state.expiry.pending.values()].map((entry) => entry.name))].sort()
    const inflight = [...new Set([...history.pending, ...expiryActive])].sort()

    // ── 预测式预热（cleanup.warmup，默认关闭）：在 planCleanup 之前算 ──
    // 候选宇宙 = 已知工具全表（known − SELF）；「未 visible」= 不在当前放行集里。
    // fail-open：预热炸了只 warn、保持原 allow 集合，绝不打断回合。
    if (cleanupConfig.warmup?.enabled === true) {
      try {
        const visibleNow = new Set<string>()
        try {
          const view = agent?.ctx?.tools?.visible?.(agent)
          if (view instanceof Map) for (const key of view.keys()) visibleNow.add(key)
        } catch {
          /* 观测失败按「全部未知」处理：预热退化为空集，fail-open */
        }
        const predicted = predictWarmup(
          {
            visibleTools: [...known]
              .filter((name) => visibleNow.has(name) && !isSelfTool(name))
              .map((name) => ({ name, description: descriptionOf.get(name) ?? '' })),
            callHistory: state.recentCalls.slice(),
            currentQuery: history.query,
            currentTurn: turn,
            pool: names.map((name) => ({ name, description: descriptionOf.get(name) ?? '' })),
            transitionCounts: state.transitionCounts.size > 0 ? state.transitionCounts : undefined,
          },
          {
            enabled: true,
            maxWarmup: cleanupConfig.warmup?.maxWarmup ?? 3,
            intentMap: (() => {
              try {
                // 24. 意图词表外部化：warmup.intentMapPath 指向的文件（~/ 展开），改词表不用重编译
                const rawPath = cleanupConfig.warmup?.intentMapPath
                if (typeof rawPath === 'string' && rawPath !== '') {
                  const resolved = rawPath.startsWith('~') ? join(homedir(), rawPath.slice(2)) : rawPath
                  if (existsSync(resolved)) {
                    const external = JSON.parse(readFileSync(resolved, 'utf8'))
                    const merged = { ...(cleanupConfig.warmup?.intentMap ?? {}) }
                    if (external && typeof external === 'object' && !Array.isArray(external)) {
                      for (const [k, v] of Object.entries(external as Record<string, unknown>)) {
                        if (Array.isArray(v)) merged[k] = [...new Set([...(merged[k] ?? []), ...v.filter((x) => typeof x === 'string')])]
                      }
                    }
                    return merged
                  }
                }
              } catch { /* 外部词表失败回退内置（fail-open） */ }
              return cleanupConfig.warmup?.intentMap ?? {}
            })(),
            useTransition: cleanupConfig.warmup?.useTransition !== false,
            coreTools: (config.coreTools?.length ? config.coreTools : pickCore(agentId)),
            // 来源先验低的工具马上会被 cleanup 判死，不预热（分母口径一致）
            sourcePriors: sourcePriors,
            sourcePriorThreshold: cleanupConfig.sourcePrior?.threshold ?? 0.05,
          },
        )
        for (const name of predicted.warmup) {
          if (!state.warmup.has(name)) state.warmup.set(name, turn)
          state.activeWarmup.add(name)
        }
        if (predicted.warmup.length > 0) {
          ctx.logger?.info?.(
            `dsh-tool-toggle: warmup turn=${turn} added=${predicted.warmup.join(',')}`,
          )
        }
      } catch (error) {
        ctx.logger?.warn?.(
          `dsh-tool-toggle: warmup failed, keeping allow set unchanged: ${String(error)}`,
        )
      }
    }

    const plan = planCleanup({
      turn,
      query: history.query,
      lookbackTurns: cleanupConfig.lookbackTurns,
      dropThreshold,
      candidates: names.filter((name) => !sourceDropped.has(name)).map((name) => ({ name, description: descriptionOf.get(name) ?? '' })),
      usage: Object.fromEntries(state.usage),
      core: pickCore(agentId),
      protectCore: cleanupConfig.protectCore === true,
      coreGrace: cleanupConfig.coreGrace ?? 0.5,
      pinned: [...pinnedForCleanup],
      explicit,
      pending: inflight,
      chain: history.chain,
    })

    // 归因字段（任务 7）：本轮全部决定（含 source-prior 合成条目）存 state，
    // 诊断 JSONL 每行带 decision.{kept,dropped}。
    const decisions: CleanupDecision[] = [...plan.decisions]
    for (const name of [...sourceDropped].sort()) {
      decisions.push({
        name,
        score: 0,
        lexical: 0,
        recency: 0,
        action: 'drop',
        reason: transientNames.has(name) ? 'transient-source' : 'source-prior',
      })
    }
    decisions.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    state.lastDecisions = decisions.map((decision) => ({ name: decision.name, reason: decision.reason, action: decision.action }))
    state.lastPlanDecisions = decisions

    // 预热豁免：租期仍有效的预热工具不进 forceDenied —— 否则 cleanup 会把刚
    // 预热进来的工具当死 schema 卸掉（预热与 pinned/explicit 同级参与 allow）。
    const next = new Set(plan.drop)
    for (const name of state.activeWarmup) next.delete(name)
    for (const name of sourceDropped) next.add(name)
    const changed = next.size !== state.forceDenied.size
      || [...next].some((name) => !state.forceDenied.has(name))
    state.forceDenied = next
    // 面板同步的数据来源就是 forceDenied：tool_permission list 会把它列进 released
    if (changed) applyTo(agentId)
    ctx.logger?.info?.(
      `dsh-tool-toggle: cleanup turn=${turn} released=${plan.drop.length} kept=${plan.keep.length}`,
    )
  }

  // 16. 两套 pending 键的配置校验：都显式设置且不等 → warn（防「配错一个键」的静默行为）
  try {
    const rawCleanup = (config.cleanup ?? {}) as { pendingExpiryTurns?: unknown; expiry?: { pendingRetentionTurns?: unknown } }
    const aSet = rawCleanup.pendingExpiryTurns !== undefined
    const bSet = rawCleanup.expiry?.pendingRetentionTurns !== undefined
    if (aSet && bSet && Number(rawCleanup.pendingExpiryTurns) !== Number(rawCleanup.expiry?.pendingRetentionTurns)) {
      ctx.logger?.warn?.(
        'dsh-tool-toggle: cleanup.pendingExpiryTurns (' + String(rawCleanup.pendingExpiryTurns) +
        ') 与 cleanup.expiry.pendingRetentionTurns (' + String(rawCleanup.expiry?.pendingRetentionTurns) +
        ') 都被显式设置且不等 —— 前者是 inflight 驻留（chain 保护），后者是未回调用回收宽限，语义不同，请确认是有意配置',
      )
    }
  } catch { /* 校验失败不阻塞启动 */ }
  const cleanupConfig = config.cleanup
    ?? { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [...DEFAULT_DEV_TOOL_PATTERNS, ...DEFAULT_PERSISTENT_TOOL_PATTERNS], protectCore: false, coreGrace: 0.5, pendingExpiryTurns: 2, expiry: { mode: 'call', stableTurns: 2 } }
  // 来源先验只读一次（文件是离线预聚合的，运行期零写入）；失败 fail-open=undefined
  let sourcePriorsCache: SourcePriors | undefined
  let priorsLoaded = false
  const loadPriorsOnce = (): SourcePriors | undefined => {
    if (!priorsLoaded) {
      priorsLoaded = true
      try {
        sourcePriorsCache = loadSourcePriors(cleanupConfig.sourcePrior ?? { enabled: false })
      } catch {
        sourcePriorsCache = undefined
      }
    }
    return sourcePriorsCache
  }

  // expiry.mode 校验：只有 'call' 已实现；'turn'/'ttl' 是配置位 —— 回退默认并留 warn，
  // 不静默改变行为（配置非法同样回退 'call'）。
  const expiryRaw = cleanupConfig.expiry
  const expiryMode = typeof expiryRaw?.mode === 'string' && expiryRaw.mode !== ''
    ? expiryRaw.mode
    : 'call'
  if (expiryMode !== 'call') {
    ctx.logger?.warn?.(
      `[dsh-tool-toggle] expiry.mode "${expiryMode}" 未实现，本轮回退 'call'（配置位保留，不静默改变行为）`,
    )
  }
  const expiryConfig = { mode: 'call' as const, stableTurns: Math.max(0, Number(expiryRaw?.stableTurns ?? 2) || 0) }

  if (diagnostics || cleanupConfig.enabled) {
    ctx.on('agent/pre-step', (payload: any, next: () => Promise<unknown>) => {
      const agentId = String(payload?.agent?.id ?? '')
      // 新轮的任何一步都说明上一轮已收口：清掉去重标记，让本轮末尾的
      // turn-stopping/idle 计一轮而不是被 5s 窗口吞掉（快速连转时尤其重要）。
      const preState = states.get(agentId)
      if (preState) preState.lastTurnEndAt = undefined
      // 43：每轮开头复位压缩标记（本轮内命中的事件再置 true）
      if (preState) preState.compactionThisTurn = false
      if (cleanupConfig.enabled) {
        // fail-open：清理逻辑炸了就保持原集合，绝不打断回合（只 warn 一次）
        try {
          runCleanup(agentId, payload)
        } catch (error) {
          ctx.logger?.warn?.(`dsh-tool-toggle: cleanup failed, keeping tool set unchanged: ${String(error)}`)
        }
        // expiry（请求级，与轮级 runCleanup 分开触发、分开持有）：每次请求组装前
        // 从 callId 队列重算 deny 集合；变了才 applyTo（compile 与 forceDenied 取并集）
        try {
          const state = states.get(agentId)
          if (state) {
            // 同一 payload 内复用 runCleanup 已解析出的 turn（若刚跑过），保证
            // cleanup 与 expiry 看到同一轮次；没有则回退 resolveTurn（不推进计数器）。
            const turn = typeof payload?.turn === 'number' && payload.turn > 0
              ? payload.turn
              : (state.lastCleanupTurn ?? 1)
            const denied = evaluateExpiry(state.expiry, {
              turn,
              stableTurns: expiryConfig.stableTurns,
              // 回收驻留用独立键（cleanup.expiry.pendingRetentionTurns，默认 2）：
              // 不复用 pendingExpiryTurns——那个键在 README 里是 inflight 保护口径
              // （0 = 永不回收），复用会让「设 0 想要永不回收」的用户得到最快回收。
              pendingRetentionTurns: cleanupConfig.expiry?.pendingRetentionTurns ?? 2,
              usage: Object.fromEntries(state.usage),
            })
            const next = new Set(denied)
            const changed = next.size !== state.expiryDenied.size || [...next].some((name) => !state.expiryDenied.has(name))
            state.expiryDenied = next
            if (changed) applyTo(agentId)
            if (denied.length > 0) {
              ctx.logger?.info?.(`dsh-tool-toggle: expiry turn=${turn} denied=${denied.join(',')} pending=${state.expiry.pending.size}`)
            }
            // 预热租约回收（复用本重算点，不新造路径）：到期未调用的预热工具退出 allow。
            // 租期口径复用 cleanup.expiry.stableTurns（默认 2 轮）；调用过则刷新租约
            // （refresh = max(进入轮, 最近调用轮)）——真在用的工具不该被回收。
            if (state.warmup.size > 0) {
              const warmStable = Math.max(0, Number(cleanupConfig.warmup?.stableTurns ?? expiryConfig.stableTurns) || 0)
              const usageSnapshot = Object.fromEntries(state.usage)
              const evicted: string[] = []
              for (const [name, addedTurn] of state.warmup) {
                const lastUsed = Number(usageSnapshot[name]?.lastUsedTurn)
                const refresh = Math.max(addedTurn, Number.isFinite(lastUsed) && lastUsed > 0 ? lastUsed : 0)
                if (turn - refresh >= warmStable) {
                  state.warmup.delete(name)
                  state.activeWarmup.delete(name)
                  evicted.push(name)
                }
              }
              if (evicted.length > 0) {
                applyTo(agentId)
                ctx.logger?.info?.(
                  `dsh-tool-toggle: warmup expired turn=${turn} reclaimed=${evicted.join(',')}`,
                )
              }
            }
          }
        } catch (error) {
          ctx.logger?.warn?.(`dsh-tool-toggle: expiry failed, keeping tool set unchanged: ${String(error)}`)
        }
      }
      if (diagnostics) {
        try {
          recordStep(agentId, payload, states.get(agentId)?.schemaCacheHit === true)
        } catch (error) {
          // fail-open：埋点炸了也绝不影响本轮请求
          ctx.logger?.warn?.(`dsh-tool-toggle: 诊断埋点失败，本轮忽略：${String(error)}`)
        }
      }
      return next()
    })
  }

  // ── 新建 agent 时立刻收窄，别等第一轮把全量 schema 发出去 ──
  ctx.on('agent/created', ({ agent }: { agent: { id: string } }) => {
    if (!agent) return
    stateOf(agent.id)
    stateOf(agent.id).lastTurnEndAt = undefined
    applyTo(agent.id)
  })

  ctx.on('agent/disposed', ({ agent }: { agent: { id: string } }) => {
    const state = agent && states.get(agent.id)
    state?.dispose?.()
    if (agent) {
      states.delete(agent.id)
      usages.delete(agent.id)
    }
    // 门禁清理：清队列、清回执、释放定时器，避免泄漏
    if (agent) {
      const gate = gates.get(agent.id)
      if (gate) {
        if (gate.timer) clearTimeout(gate.timer)
        gate.timer = undefined
        gate.queue.length = 0
        gate.receipts.length = 0
        gate.bypassed.length = 0
        gate.seen.clear()
        gate.current = undefined
        gates.delete(agent.id)
      }
    }
  })

  // ── 模型侧的工具权限工具（两个名字指向同一实现：tool_permission 为主，tool_toggle 兼容旧调用） ──
  const permissionTool = {
    name: 'tool_permission',
    description:
      'Manage which tools are exposed in THIS DSH session, per turn. Tools outside the allow set are removed from the request schema, so hiding them cuts context tokens. `action:"list"` shows visible/hidden tools, the default policy and available groups. `action:"on"`/`"off"` with `names` (exact names or `prefix_`/`prefix*` patterns) or `group` opens/closes tools; `scope:"turn"` (default) applies to the CURRENT turn only and is reclaimed at turn end, `scope:"session"` persists until `reset`. `action:"policy"` sets the standing per-turn defaults with `allow`/`deny` (patterns, deny wins); `action:"reset"` clears all session overrides and turn overrides.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'on', 'off', 'policy', 'reset'], description: 'list | on | off | policy | reset' },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact tool names or patterns (`dsh_browser_`, `agent_teams*`) to open or close.',
        },
        group: { type: 'string', description: 'Bundle name from config.groups.' },
        scope: {
          type: 'string',
          enum: ['turn', 'session'],
          description: 'turn = only the current round (default), session = until reset.',
        },
        allow: {
          type: 'array',
          items: { type: 'string' },
          description: 'With action:"policy": standing per-turn allow patterns.',
        },
        deny: {
          type: 'array',
          items: { type: 'string' },
          description: 'With action:"policy": standing per-turn deny patterns (wins over allow).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    } as unknown as Record<string, unknown>,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        // JSON Schema 的 required 只属于 object（列出必需的属性名）；
        // 挂在 array 属性上会被宿主校验器拒绝：
        // 'schema.properties.visible.required is not supported on type "array"'
        required: ['visible', 'hidden', 'groups'],
        properties: {
          visible: { type: 'array', items: { type: 'string' } },
          hidden: { type: 'array', items: { type: 'string' } },
          groups: { type: 'array', items: { type: 'string' } },
          /** PTC 会话标记：程序内绑定工具不受本插件控制 */
          ptc: { type: 'boolean' },
          /** 本轮被清理强制卸载的工具（面板据此显示为关闭，不是「面板开着、实际没注入」） */
          released: { type: 'array', items: { type: 'string' } },
          /** 本轮被 expiry（调用级临时令牌）禁止的工具：与 released 分开报，两者触发点不同 */
          expiring: { type: 'array', items: { type: 'string' } },
          /** 14. inflight 工具的剩余驻留期（轮）：expiry 队列 active callId 的工具逐个报「还剩几轮」 */
          inflightRetentionLeft: { type: 'object', additionalProperties: false },
          /** 14. expiry 队列同一口径的独立键（与 inflight 分开命名，防运维配错键） */
          expiryRetentionLeft: { type: 'object', additionalProperties: false },
          gate: {
            type: 'object',
            // 宿主的 schema 校验器拒绝 type 数组（['string','null'] 会报
            // 'must be a single type string'），所以 current/currentText 不进 schema：
            // 它们运行期可以为 null，作为附加字段返回即可。
            additionalProperties: true,
            required: ['enabled', 'limit', 'queued', 'length'],
            properties: {
              enabled: { type: 'boolean' },
              limit: { type: 'number' },
              length: { type: 'number' },
              queued: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'from', 'text', 'at'],
                  properties: {
                    id: { type: 'string' },
                    from: { type: 'string' },
                    text: { type: 'string' },
                    at: { type: 'number' },
                  },
                },
              },
              bypassed: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'text', 'at'],
                  properties: {
                    id: { type: 'string' },
                    text: { type: 'string' },
                    at: { type: 'number' },
                  },
                },
              },
            },
          },
          turn: {
            type: 'object',
            additionalProperties: false,
            required: ['number', 'opened', 'closed', 'scoped'],
            properties: {
              number: { type: 'number' },
              opened: { type: 'array', items: { type: 'string' } },
              closed: { type: 'array', items: { type: 'string' } },
              scoped: { type: 'boolean' },
            },
          },
          policy: {
            type: 'object',
            additionalProperties: false,
            required: ['allow', 'deny', 'sessionOpened', 'sessionClosed'],
            properties: {
              allow: { type: 'array', items: { type: 'string' } },
              deny: { type: 'array', items: { type: 'string' } },
              sessionOpened: { type: 'array', items: { type: 'string' } },
              sessionClosed: { type: 'array', items: { type: 'string' } },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (
        _args: unknown,
        value: {
          visible: string[]
          hidden: string[]
          groups: string[]
          gate?: {
            enabled: boolean
            limit: number
            current: string | null
            currentText: string | null
            length: number
            queued: Array<{ id: string; from: string; text: string }>
            bypassed: Array<{ id: string; text: string; at: number }>
          }
          turn?: { number: number; opened: string[]; closed: string[]; scoped: boolean }
          policy?: { allow: string[]; deny: string[]; sessionOpened: string[]; sessionClosed: string[] }
          note?: string
          /** PTC 会话标记（restrictable 与核心候选交集空且 known 非空） */
          ptc?: boolean
        },
      ) => [
        {
          type: 'text',
          text: [
            `visible (${value.visible.length}): ${value.visible.join(', ') || '(none)'}`,
            `hidden (${value.hidden.length}): ${value.hidden.join(', ') || '(none)'}`,
            value.policy === undefined
              ? ''
              : `默认策略: 允许[${value.policy.allow.join(', ') || '(无)'}] 禁止[${value.policy.deny.join(', ') || '(无)'}] · 会话追加[${value.policy.sessionOpened.join(', ') || '(无)'}] 会话禁止[${value.policy.sessionClosed.join(', ') || '(无)'}]`,
            value.turn === undefined
              ? ''
              : `第 ${value.turn.number} 轮已结束 · 本轮临时打开[${value.turn.opened.join(', ') || '(无)'}] 本轮临时禁止[${value.turn.closed.join(', ') || '(无)'}] · 每轮回收=${value.turn.scoped ? 'on' : 'off'}`,
            `groups: ${value.groups.join(', ')}`,
            value.ptc
              ? '（PTC 会话：read/edit/pwsh 等程序内绑定工具不进入 tools 服务、不受本插件控制；层注册工具如 nebula 可正常开关——怎么开见下方语法；工具图结构见系统提示词）'
              : '（工具图：有哪些工具/依赖/怎么申请/关闭规则，见系统提示词中的「## 工具图」段）',
            value.gate === undefined
              ? ''
              : [
                  `群消息门禁: ${value.gate.enabled ? 'on' : 'off'}  上限 ${value.gate.limit}  排队 ${value.gate.length}`,
                  `处理中: ${value.gate.current === null ? '(无)' : `${value.gate.current} ${value.gate.currentText ?? ''}`}`,
                  ...value.gate.queued.map((item, index) => `  ${index + 1}. ${item.from}: ${item.text}`),
                  ...(value.gate.bypassed.length === 0
                    ? []
                    : ['旁路（未走门禁，仅观测）:', ...value.gate.bypassed.map((item) => `  - ${item.text || item.id}`)]),
                ].join('\n'),
            value.note ?? '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
    async execute(
      args: {
        action: string
        names?: string[]
        group?: string
        scope?: string
        allow?: string[]
        deny?: string[]
      },
      exec: ToolExec,
    ) {
      const agentId = exec.agent?.id
      if (!agentId) throw new Error('tool_permission requires an agent-scoped context')
      const state = stateOf(agentId)
      /** turn（默认）= 只活本轮；session = 活到 reset */
      const scope: 'turn' | 'session' = args.scope === 'session' ? 'session' : 'turn'

      let ptcBlocked: string[] = []
      if (args.action === 'on' || args.action === 'off') {
        const targets: string[] = []
        const names = normalizeStringList(args.names)
        if (names.length > 0) targets.push(...names)
        if (args.group) targets.push(`group:${args.group}`)
        if (targets.length === 0) throw new Error('provide `names` and/or `group`')
        const bucket =
          args.action === 'on'
            ? scope === 'session'
              ? state.extra
              : state.turnExtra
            : scope === 'session'
              ? state.denied
              : state.turnDenied
        for (const t of targets) bucket.add(t)
        if (args.action === 'on') {
          // 用户/模型明确要开：从强制卸载集合 + 调用级临时禁止里摘掉，会话级开启视为 pin
          for (const name of expandEntries(agentId, new Set(targets), knownOf(agentId))) {
            state.forceDenied.delete(name)
            state.expiryDenied.delete(name)
            if (scope === 'session') state.pinned.add(name)
          }
        }
        applyTo(agentId)
        const agent0 = ctx.agents?.get?.(agentId)
        const restrictableSet0 = agent0 ? restrictableNamesOf(ctx, agent0) : undefined
        if (restrictableSet0) {
          for (const t of targets) {
            if (t.startsWith('group:')) continue
            // PTC 可由工具层供应具名程序绑定，但其投影不等同于可控制的注册工具。
            if (!restrictableSet0.has(t) && !(restrictableSet0.has('run_code') && visibleNamesOf(ctx, agent0).has(t))) ptcBlocked.push(t)
          }
        }
      } else if (args.action === 'policy') {
        const allow = normalizeStringList(args.allow)
        const deny = normalizeStringList(args.deny)
        if (allow.length === 0 && deny.length === 0) throw new Error('policy needs `allow` and/or `deny`')
        for (const p of allow) state.policyAllow.add(p)
        for (const p of deny) state.policyDeny.add(p)
        applyTo(agentId)
      } else if (args.action === 'reset') {
        state.extra.clear()
        state.denied.clear()
        state.policyAllow.clear()
        state.policyDeny.clear()
        state.turnExtra.clear()
        state.turnDenied.clear()
        state.forceDenied.clear()
        state.pinned.clear()
        // 预热租约随会话重置：不清的话 reset 后旧租约会把已 reset 的工具重新放回 allow
        state.warmup.clear()
        state.activeWarmup.clear()
        state.recentCalls.length = 0
        state.newlyConnected.clear()
        state.lastDecisions = undefined
        state.lastCleanupTurn = undefined
        // 调用级临时令牌随会话重置：未回结果队列丢弃（结果不会再来），
        // 否则 reset 后下一轮 pre-step 会把永不到来的 pending 重新算进 expiryDenied。
        state.expiryDenied.clear()
        state.expiry.pending.clear()
        applyTo(agentId)
      }

      const agent = ctx.agents?.get?.(agentId)
      const view = agent ? visibleNamesOf(ctx, agent) : undefined
      const knownSet = agent ? knownNamesOf(ctx, agent) : new Set<string>()
      const known = [...knownSet].sort()
      const visible = view ? [...view].filter((n) => n !== 'run_code').sort() : []
      const hidden = known.filter((n) => !visible.includes(n) && n !== 'run_code')
      const gate = gateConfig.showInUi ? statusOf(agentId) : undefined
      const ptc = isPtcSession(agentId)
      return {
        visible,
        hidden,
        ptc,
        groups: Object.keys(config.groups),
        /** 本轮被清理强制卸载的工具（面板据此显示为关闭，不是「面板开着、实际没注入」） */
        released: [...state.forceDenied].sort(),
        /** 本轮被 expiry（调用级临时令牌）禁止的工具：与 released 分开报，面板才能
         *  区分「清理卸载」和「结果迟迟未回被临时禁止」—— 两者触发点、生命周期都不同 */
        expiring: [...state.expiryDenied].sort(),
      // 14. 剩余驻留期（轮）：expiry 队列 active callId 的工具逐个报「还剩几轮」，
      // 与 cleanup 的 inflight 窗口分开命名 —— 两个键默认都是 2，运维极易配错。
      inflightRetentionLeft: (() => {
        const out: Record<string, number> = {}
        const turnNow = Math.max(1, state.lastCleanupTurn ?? 1)
        const stable = Math.max(0, Number(cleanupConfig.expiry?.stableTurns ?? 2))
        const retention = Math.max(0, Number(cleanupConfig.expiry?.pendingRetentionTurns ?? 2))
        for (const [, entry] of state.expiry.pending) {
          if (!entry?.name) continue
          const callTurn = Number(entry.turn) > 0 ? Number(entry.turn) : 0
          out[entry.name] = callTurn > 0 ? Math.max(0, stable + retention - (turnNow - callTurn)) : stable + retention
        }
        return out
      })(),
      expiryRetentionLeft: (() => {
        const out: Record<string, number> = {}
        const turnNow = Math.max(1, state.lastCleanupTurn ?? 1)
        const stable = Math.max(0, Number(cleanupConfig.expiry?.stableTurns ?? 2))
        const retention = Math.max(0, Number(cleanupConfig.expiry?.pendingRetentionTurns ?? 2))
        for (const [, entry] of state.expiry.pending) {
          if (!entry?.name) continue
          const callTurn = Number(entry.turn) > 0 ? Number(entry.turn) : 0
          out[entry.name] = callTurn > 0 ? Math.max(0, stable + retention - (turnNow - callTurn)) : stable + retention
        }
        return out
      })(),
        turn: {
          number: state.turns,
          opened: [...state.turnExtra].sort(),
          closed: [...state.turnDenied].sort(),
          scoped: config.turnScoped !== false,
        },
        policy: {
          allow: [...(config.defaultAllow ?? DEFAULT_DEV_TOOL_PATTERNS), ...state.policyAllow].sort(),
          deny: [...(config.defaultDeny ?? []), ...state.policyDeny].sort(),
          sessionOpened: [...state.extra].sort(),
          sessionClosed: [...state.denied].sort(),
        },
        ...(gate === undefined ? {} : { gate }),
        note: `core=${config.coreTools.length} · 本轮 开${state.turnExtra.size}/关${state.turnDenied.size} · 会话 开${state.extra.size}/关${state.denied.size} · policy 允${state.policyAllow.size}/禁${state.policyDeny.size}${ptc ? ' · PTC 会话：程序内绑定工具不受本插件控制' : ''}${ptcBlocked.length > 0 ? ` · 请求的 ${ptcBlocked.join(', ')} 是程序内绑定工具，toggle 管不到；命令行类操作用 cua_run_code，或把脚本文本发给有工具面的会话代跑` : ''}${
          gate === undefined
            ? ''
            : ` · gate=${gate.enabled ? 'on' : 'off'} 处理中=${gate.current ? 1 : 0} 排队=${gate.length}/${gate.limit}`
        }`,
      }
    },
  }

  // ── 工具图（load-time 系统提示词段）──
  // 模型一加载就看到工具世界的静态结构；动态现状（本轮开/关）仍走 tool_permission list。
  // systemPrompt 服务缺失的形态（理论上的精简宿主）跳过，不影响开关工具本身。
  const graphConfig = config.graph ?? { enabled: true, dependencies: [], humanPlugins: ['@lidaxi/prompt-enhance（提示词增强）', 'dsh-help-me-to-ask（提问引导）'] }
  if (graphConfig.enabled !== false) {
    try {
      const section = renderToolGraph({
        groups: config.groups,
        ptcNote: true,
        selfTools: selfToolNames(),
        contextTools: contextToolNames(),
        coreTools: config.coreTools,
        cleanup: {
          enabled: (config.cleanup?.enabled ?? true) !== false,
          lookbackTurns: config.cleanup?.lookbackTurns ?? 5,
          dropThreshold: config.cleanup?.dropThreshold ?? 0.5,
          protectCore: config.cleanup?.protectCore ?? false,
          coreGrace: config.cleanup?.coreGrace ?? 0.5,
          protect: config.cleanup?.protect ?? [...DEFAULT_DEV_TOOL_PATTERNS],
        },
        dependencies: graphConfig.dependencies ?? [],
        humanPlugins: graphConfig.humanPlugins ?? [],
        turnScoped: config.turnScoped !== false,
      })
      // 30. graphVersion：工具图内容（分组 + 清理参数）的短哈希 —— 模型可感知「图变了」，
      // 配合 decision 归因排查「模型为什么不知道某工具」时有据可查。
      const graphVersion = createHash('sha256')
        .update(JSON.stringify({ groups: config.groups, cleanup: config.cleanup, coreTools: config.coreTools, contextTools: contextToolNames() }))
        .digest('hex').slice(0, 8)
      const sectionWithVersion = section.endsWith('\n') ? section + 'graphVersion: ' + graphVersion + '\n' : section + '\ngraphVersion: ' + graphVersion + '\n'
      // 宿主 section API 是具名对象形态（name + text），与 dsh-genui / dsh-tencent-docs 一致；
      // 传裸字符串会被静默跳过——段永远不渲染（v0.5.22 的 bug，v0.5.23 修复）。
      ctx.effect(() => {
        const unregister = (ctx as unknown as { systemPrompt?: { section: (s: { name: string; order: number; text: string }) => () => void } }).systemPrompt?.section({
          name: 'dsh-tool-toggle:tool-graph',
          order: 40,
          text: sectionWithVersion,
        })
        return () => unregister?.()
      }, 'dsh-tool-toggle: tool graph section')
    } catch (e) {
      ctx.logger?.warn?.('[dsh-tool-toggle] 工具图注入失败（systemPrompt 服务不可用？）：' + String(e))
    }
  }

  // tool_permission 是主名（每轮默认工具权限）；tool_toggle 保留给旧文档与旧的调用方
  ctx.tools.register(permissionTool as never)
  ctx.tools.register({
    ...permissionTool,
    name: 'tool_toggle',
    description:
      'Alias of tool_permission. View or change which tools are exposed in THIS session: `action:"list"`; `action:"on"`/`"off"` with names/group — `scope:"turn"` (default) lasts only the current turn, `scope:"session"` until reset; `action:"policy"` for standing defaults; `action:"reset"` clears everything.',
  } as never)


  // 工具节省面板：Host 侧路由（prefix /tool-toggle）。数据源只读诊断 JSONL，
  // 不写、不触发任何工具开关；dashboard 关闭时整个路由不注册（404）。
  // fail-open：webServer 不可用/注册抛错 → 只 warn，面板缺席但插件照常。
  try {
    const webServer = (ctx as unknown as { get?: (name: string) => unknown }).get?.('webServer') as
      | { register: (route: { kind: string; path: string; handler: (req: any, res: any) => void }) => void }
      | undefined
    const dashboardCfg = config.diagnostics?.dashboard
    if (webServer && dashboardCfg?.enabled !== false) {
      const jsonlPath = config.diagnostics?.path ?? 'diagnostics/tool-usage.jsonl'
      const routeDeps: DashboardRouteDeps = {
        jsonlPath,
        config: {
          baselineTokens: dashboardCfg?.baselineTokens ?? 11000,
          exportFormats: dashboardCfg?.exportFormats,
          compareEnabled: dashboardCfg?.compareEnabled === true,
          coreTools: config.coreTools ?? [],
        },
      }
      webServer.register({
        kind: 'prefix',
        path: '/tool-toggle',
        handler: (req, res) => {
          dashboardHandler(req, res, { ...routeDeps, compareEnabled: dashboardCfg?.compareEnabled === true })
        },
      })
      ctx.logger?.info?.('[dsh-tool-toggle] dashboard route registered: /tool-toggle')
    }
  } catch (error) {
    ctx.logger?.warn?.('[dsh-tool-toggle] dashboard route registration failed: ' + String(error))
  }

  ctx.logger?.info?.(
    `[dsh-tool-toggle] active — core=${config.coreTools.length} groups=${Object.keys(config.groups).length} per-turn=${config.turnScoped ? 'on' : 'off'}`,
  )
}
