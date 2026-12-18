/**
 * 工具 schema 节省可视化面板 —— Host 侧数据层 + HTTP handler（纯函数 + 只读文件）。
 *
 * 口径（写进 README，防误读）：
 *  - costClass 四类，每个工具必须落入其一：
 *      attributable : 继承工具，被 restrict/cleanup 隐藏后省下的 token 算收益
 *      own-layer    : ops_ / dev_ / 插件自注册前缀工具，天然绕过 restrict，固定成本
 *      self-tool    : tool_permission / tool_toggle（SELF_TOOLS）+ 上下文管理工具（CONTEXT_TOOLS，常驻放行），固定成本
 *      core-floor   : 自适应核心集（coreTools 候选交集），固定成本
 *  - savedAttributableTokens = costClass=attributable 且 status 非 visible 的工具 token 之和。仅此计入收益。
 *  - fixedCostTokens = ownLayerTokens + selfToolsTokens + coreFloorTokens，不参与节省计算。
 *  - baselineTokens 仅作参考列，不用于任何差值 —— 基线本身含 fixed cost，直接相减会把固定成本误算成节省。
 *  - 与既有验收口径一致：visible 地板 = own-layer 数 + 2（固定成本地板）。
 *
 * 硬约束：只读 JSONL，不写、不触发任何工具开关；query 只允许 queryHash 出现；失败 fail-open（空态/原值），绝不显示假数字。
 */
import { existsSync, readFileSync } from 'node:fs'
import { SELF_TOOLS, DEFAULT_CONTEXT_TOOLS } from './constants.js'

/** own-layer 前缀表（与 pickBasicCore 的自适应前缀同源口径） */
/**
 * 工具 schema 节省可视化面板 —— Host 侧数据层 + HTTP handler（纯函数 + 只读文件）。
 *
 * 口径（写进 README，防误读）：
 *  - costClass 四类，每个工具必须落入其一：
 *      attributable : 继承工具，被 restrict/cleanup 隐藏后省下的 token 算收益
 *      own-layer    : ops_ / dev_ / 插件自注册前缀工具，天然绕过 restrict，固定成本
 *      self-tool    : tool_permission / tool_toggle（SELF_TOOLS）+ 上下文管理工具（CONTEXT_TOOLS，常驻放行），固定成本
 *      core-floor   : 自适应核心集（coreTools 候选交集），固定成本
 *  - savedAttributableTokens = Σ(costClass=attributable 且 status∈{hidden,released}
 *    的工具的 estimatedTokens)。仅此计入收益。
 *  - fixedCostTokens = ownLayerTokens + selfToolsTokens + coreFloorTokens，不参与节省计算。
 *  - baselineTokens 仅作参考列，不用于任何差值 —— 基线本身含 fixed cost，
 *    直接相减会把固定成本误算成节省。
 *  - 与既有验收口径一致：visible 地板 = own-layer 数 + 2（固定成本地板）。
 *
 * 硬约束：只读 JSONL，不写、不触发任何工具开关；query 只允许 queryHash 出现；
 * 失败 fail-open（空态/原值），绝不显示假数字。
 */


/** own-layer 前缀表（与 pickBasicCore 的自适应前缀同源口径） */
export const OWN_LAYER_PREFIXES: readonly string[] = [
  'ops_', 'dev_', 'agent_teams_', 'dsh_bus_', 'pipeline_', 'team_task_', 'file_', 'fs_',
]

export type CostClass = 'attributable' | 'own-layer' | 'self-tool' | 'core-floor'

export type DashboardToolRow = {
  name: string
  status: 'visible' | 'hidden' | 'released' | 'expiring'
  callCount: number
  estimatedTokens: number
  costClass: CostClass
}

export type DashboardRound = {
  turn: number
  toolDefinitionTokens: number
  visibleCount: number
  released: string[]
  expiring: string[]
  savedAttributableTokens: number
  fixedCostTokens: number
}

export type DashboardSummary = {
  visibleCount: number
  totalCount: number
  toolDefinitionTokens: number
  baselineTokens: number
  savedAttributableTokens: number
  fixedCostTokens: number
  fixedCostBreakdown: { ownLayerTokens: number; selfToolsTokens: number; coreFloorTokens: number }
  prefixInvalidations: number
  totalTurns: number
}

export type DashboardPayload = {
  summary: DashboardSummary
  rounds: DashboardRound[]
  tools: DashboardToolRow[]
  decisions: Array<{ reason: string; count: number }>
  meta: { sessionId: string; generatedAt: string; dataSource: 'jsonl' | 'empty' }
}

export type DashboardConfig = {
  /** 核心集（core-floor 归类用；Host 侧传 config.coreTools） */
  coreTools?: string[]
  enabled?: boolean
  /** 参考列，不参与差值（默认 11000） */
  baselineTokens?: number
  exportFormats?: string[]
  compareEnabled?: boolean
}

/** 空态 payload：数据缺失时前端显示「—」，绝不显示假数字 */
export const EMPTY_PAYLOAD: DashboardPayload = {
  summary: {
    visibleCount: 0,
    totalCount: 0,
    toolDefinitionTokens: 0,
    baselineTokens: 0,
    savedAttributableTokens: 0,
    fixedCostTokens: 0,
    fixedCostBreakdown: { ownLayerTokens: 0, selfToolsTokens: 0, coreFloorTokens: 0 },
    prefixInvalidations: 0,
    totalTurns: 0,
  },
  rounds: [],
  tools: [],
  decisions: [],
  meta: { sessionId: '', generatedAt: '', dataSource: 'empty' },
}

/** 严格归类：名字非法的工具返回 null（未命中任何类）→ 调用方 fallback own-layer 并 warn */
export function classifyCostClassStrict(name: string, coreTools: readonly string[] = []): CostClass | null {
  if (typeof name !== 'string' || name === '') return null
  if (
    (SELF_TOOLS as readonly string[]).includes(name) ||
    // 上下文管理工具（常驻放行的基础设施）：面板按默认名单归类；config.contextTools
    // 自定义时面板是只读近似——反正它们永远在场，token 计入固定成本而非「可归因节省」。
    (DEFAULT_CONTEXT_TOOLS as readonly string[]).includes(name)
  )
    return 'self-tool'
  if (OWN_LAYER_PREFIXES.some((prefix) => name.startsWith(prefix))) return 'own-layer'
  if (coreTools.includes(name)) return 'core-floor'
  return 'attributable'
}

/** 归类（带 fallback）：未命中任何类 → own-layer + warn（保守方向：固定成本） */
export function classifyCostClass(name: string, coreTools: readonly string[] = [], warnings: Array<string> = []): CostClass {
  const strict = classifyCostClassStrict(name, coreTools)
  if (strict) return strict
  warnings.push(`工具 ${JSON.stringify(name)} 未命中任何成本类别，fallback 到 own-layer（固定成本）`)
  return 'own-layer'
}

/** 读 JSONL 并按 sessionId 过滤；任何失败 → []（fail-open） */
export function readSessionRecords(path: string, sessionId: string | undefined): unknown[] {
  if (typeof path !== 'string' || path === '' || typeof sessionId !== 'string' || sessionId === '') return []
  try {
    if (!existsSync(path)) return []
    const text = readFileSync(path, 'utf8')
    if (text.trim() === '') return []
    const out: unknown[] = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const record = JSON.parse(trimmed)
        if (record && typeof record === 'object' && (record as { sessionId?: unknown }).sessionId === sessionId) out.push(record)
      } catch {
        /* 坏行跳过（诊断埋点本来就容忍坏行） */
      }
    }
    return out
  } catch {
    return []
  }
}
/** 汇总一层 JSONL 记录 → 面板 payload（纯函数） */
export function buildDashboardPayload(
  records: readonly unknown[],
  config: DashboardConfig = {},
  warnings: Array<string> = [],
): DashboardPayload {
  if (!Array.isArray(records) || records.length === 0) {
    return { ...EMPTY_PAYLOAD, meta: { ...EMPTY_PAYLOAD.meta, dataSource: 'empty' } } as DashboardPayload
  }
  const coreTools = Array.isArray(config.coreTools) ? config.coreTools : []
  const baselineTokens = Math.max(0, Number(config.baselineTokens ?? 11000) || 0)

  const tools = new Map<string, DashboardToolRow>()
  const ensureTool = (name: string, tokens: number): DashboardToolRow => {
    let row = tools.get(name)
    if (!row) {
      if (name === '') warnings.push('tool name 为空，fallback 到 own-layer（固定成本）')
      row = { name, status: 'hidden', callCount: 0, estimatedTokens: 0, costClass: classifyCostClass(name, coreTools, warnings) }
      tools.set(name, row)
    }
    row.estimatedTokens = Math.max(row.estimatedTokens, Math.max(0, Math.floor(tokens)))
    return row
  }

  const rounds: DashboardRound[] = []
  let prefixPrev: string | undefined
  let prefixInvalidations = 0
  const decisionCounts = new Map<string, number>()

  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    const row = record as Record<string, unknown>
    const turn = Number(row.turn) > 0 ? Math.floor(Number(row.turn)) : 0
    const enabled = Array.isArray(row.enabledTools) ? row.enabledTools : []
    const visibleNames = new Set<string>()
    for (const entry of enabled) {
      if (!entry || typeof entry !== 'object') continue
      const name = String((entry as { name?: unknown }).name ?? '')
      if (name === '') continue
      const tokens = Number((entry as { estimatedDefinitionTokens?: unknown }).estimatedDefinitionTokens) || 0
      ensureTool(name, tokens)
      visibleNames.add(name)
    }
    for (const tool of tools.values()) {
      if (visibleNames.has(tool.name)) tool.status = 'visible'
      else if (tool.status !== 'released') tool.status = 'hidden'
    }
    const released = new Set<string>()
    const expiring = new Set<string>()
    const decision = row.decision
    if (decision && typeof decision === 'object') {
      const dropped = Array.isArray((decision as { dropped?: unknown }).dropped) ? (decision as { dropped: unknown[] }).dropped : []
      for (const item of dropped) {
        if (!item || typeof item !== 'object') continue
        const name = String((item as { tool?: unknown }).tool ?? '')
        const reason = String((item as { reason?: unknown }).reason ?? '')
        if (name === '' || reason === '') continue
        decisionCounts.set(reason, (decisionCounts.get(reason) ?? 0) + 1)
        released.add(name)
      }
      const kept = Array.isArray((decision as { kept?: unknown }).kept) ? (decision as { kept: unknown[] }).kept : []
      for (const item of kept) {
        if (!item || typeof item !== 'object') continue
        const name = String((item as { tool?: unknown }).tool ?? '')
        if (name !== '') expiring.add(name)
      }
    }
    for (const name of released) {
      const tool = tools.get(name)
      if (tool) tool.status = 'released'
    }

    const toolDefinitionTokens = enabled.reduce(
      (sum, entry) => sum + (Number((entry as { estimatedDefinitionTokens?: unknown }).estimatedDefinitionTokens) || 0),
      0,
    )
    const signature = [...visibleNames].sort().join('\0')
    if (prefixPrev !== undefined && prefixPrev !== signature) prefixInvalidations += 1
    prefixPrev = signature

    // 每轮口径：仅 attributable 且非 visible 的工具计入节省；固定成本三条
    let savedAttributableTokens = 0
    let fixedCostTokens = 0
    const breakdown = { ownLayerTokens: 0, selfToolsTokens: 0, coreFloorTokens: 0 }
    for (const tool of tools.values()) {
      if (tool.costClass !== 'attributable') {
        fixedCostTokens += tool.estimatedTokens
        if (tool.costClass === 'own-layer') breakdown.ownLayerTokens += tool.estimatedTokens
        if (tool.costClass === 'self-tool') breakdown.selfToolsTokens += tool.estimatedTokens
        if (tool.costClass === 'core-floor') breakdown.coreFloorTokens += tool.estimatedTokens
        continue
      }
      if (tool.status !== 'visible') savedAttributableTokens += tool.estimatedTokens
    }

    const callCounts = row.callCounts
    if (callCounts && typeof callCounts === 'object') {
      for (const [name, count] of Object.entries(callCounts as Record<string, unknown>)) {
        const tool = tools.get(String(name))
        if (tool) tool.callCount = Math.max(tool.callCount, Math.max(0, Math.floor(Number(count) || 0)))
      }
    }

    rounds.push({
      turn,
      toolDefinitionTokens,
      visibleCount: visibleNames.size,
      released: [...released].sort(),
      expiring: [...expiring].sort(),
      savedAttributableTokens,
      fixedCostTokens,
    })
  }

  const toolRows = [...tools.values()]
  const last = rounds[rounds.length - 1]
  const summary: DashboardSummary = {
    visibleCount: last?.visibleCount ?? 0,
    totalCount: toolRows.length,
    toolDefinitionTokens: last?.toolDefinitionTokens ?? 0,
    baselineTokens,
    savedAttributableTokens: last?.savedAttributableTokens ?? 0,
    fixedCostTokens: last?.fixedCostTokens ?? 0,
    fixedCostBreakdown: {
      ownLayerTokens: toolRows.filter((t) => t.costClass === 'own-layer').reduce((s, t) => s + t.estimatedTokens, 0),
      selfToolsTokens: toolRows.filter((t) => t.costClass === 'self-tool').reduce((s, t) => s + t.estimatedTokens, 0),
      coreFloorTokens: toolRows.filter((t) => t.costClass === 'core-floor').reduce((s, t) => s + t.estimatedTokens, 0),
    },
    prefixInvalidations,
    totalTurns: rounds.length,
  }

  return {
    summary,
    rounds,
    tools: toolRows.sort((a, b) => b.estimatedTokens - a.estimatedTokens),
    decisions: [...decisionCounts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    meta: {
      sessionId: String((records[0] as { sessionId?: unknown })?.sessionId ?? ''),
      generatedAt: new Date().toISOString(),
      dataSource: 'jsonl',
    },
  }
}
/** 口径脚注原文（导出必须携带） */
export const DASHBOARD_FOOTNOTE =
  'savedAttributableTokens 只统计继承工具被隐藏的节省；own-layer / SELF_TOOLS / core-floor 为固定成本，不计入。'

export type ExportFormat = 'md' | 'json' | 'html'

/** 导出格式合法性（非法 → null，handler 回 400） */
export function normalizeExportFormat(format: unknown): ExportFormat | null {
  return format === 'md' || format === 'json' || format === 'html' ? format : null
}

/** Markdown 导出：摘要卡片 + 逐轮表 + 工具明细表 */
export function exportMarkdown(payload: DashboardPayload): string {
  const lines: string[] = []
  lines.push('# 工具 schema 节省报告')
  lines.push('')
  lines.push('> ' + DASHBOARD_FOOTNOTE)
  lines.push('')
  const s = payload.summary
  lines.push('## 摘要')
  lines.push('')
  lines.push('| 指标 | 值 |')
  lines.push('|---|---|')
  lines.push(`| 可见 / 全量 | ${s.visibleCount} / ${s.totalCount} |`)
  lines.push(`| 本轮定义 token | ${s.toolDefinitionTokens}（基线 ${s.baselineTokens} 仅参考，不参与差值） |`)
  lines.push(`| 可归因节省 | ${s.savedAttributableTokens} |`)
  lines.push(`| 固定成本 | ${s.fixedCostTokens}（own-layer ${s.fixedCostBreakdown.ownLayerTokens} / self-tool ${s.fixedCostBreakdown.selfToolsTokens} / core-floor ${s.fixedCostBreakdown.coreFloorTokens}） |`)
  lines.push(`| 前缀失效比 | ${s.prefixInvalidations}/${s.totalTurns} |`)
  lines.push('')
  lines.push('## 逐轮')
  lines.push('')
  lines.push('| turn | 定义 token | 可见 | 可归因节省 | 固定成本 | released |')
  lines.push('|---|---|---|---|---|---|')
  for (const round of payload.rounds) {
    lines.push(`| ${round.turn} | ${round.toolDefinitionTokens} | ${round.visibleCount} | ${round.savedAttributableTokens} | ${round.fixedCostTokens} | ${round.released.join(', ')} |`)
  }
  lines.push('')
  lines.push('## 工具明细')
  lines.push('')
  lines.push('| 工具 | 状态 | 成本类别 | 调用次数 | 估算 token |')
  lines.push('|---|---|---|---|---|')
  for (const tool of payload.tools) {
    lines.push(`| ${tool.name} | ${tool.status} | ${tool.costClass} | ${tool.callCount} | ${tool.estimatedTokens} |`)
  }
  lines.push('')
  lines.push(DASHBOARD_FOOTNOTE)
  lines.push('')
  return lines.join('\n')
}

/** JSON 导出：与 /data 同构（键集合一致） */
export function exportJson(payload: DashboardPayload): string {
  return JSON.stringify({ ...payload, meta: { ...payload.meta, generatedAt: new Date().toISOString() } }, null, 2)
}
/** HTML 导出：dashboard 静态快照（数据内联，无 fetch） */
export function exportHtml(payload: DashboardPayload): string {
  const rows: string[] = []
  for (const round of payload.rounds) {
    rows.push(`<tr><td>${round.turn}</td><td>${round.toolDefinitionTokens}</td><td>${round.visibleCount}</td><td>${round.savedAttributableTokens}</td><td>${round.fixedCostTokens}</td></tr>`)
  }
  const toolRows: string[] = []
  for (const tool of payload.tools) {
    toolRows.push(`<tr><td>${tool.name}</td><td>${tool.status}</td><td>${tool.costClass}</td><td>${tool.callCount}</td><td>${tool.estimatedTokens}</td></tr>`)
  }
  return [
    '<!doctype html>',
    '<head>',
    '<meta charset="utf-8">',
    '<title>tool-toggle dashboard snapshot</title>',
    htmlStyle(),
    '</head>',
    '<body>',
    '<h1>tool schema savings (snapshot)</h1>',
    htmlCards(payload),
    htmlRounds(rows),
    htmlTools(toolRows),
    '<script>window.__DASHBOARD_DATA__ = ' + JSON.stringify(payload) + ';</script>',
    '</body>',
    '</html>'
  ].join("\n")
}
function htmlStyle(): string {
  return [
    '<style>',
    'body { font-family: system-ui, sans-serif; margin: 24px; color: #222; background: #fff; }',
    'table { border-collapse: collapse; margin-top: 12px; }',
    'th, td { border: 1px solid #ddd; padding: 4px 10px; font-size: 12px; text-align: left; }',
    '.cards { display: flex; gap: 12px; margin: 12px 0; }',
    '.card { border: 1px solid #ddd; border-radius: 8px; padding: 10px 14px; min-width: 160px; }',
    '.note { color: #666; font-size: 12px; }',
    '.warn { color: #a00; font-weight: 600; }',
    '</style>'
  ].join("\n")
}

function htmlCards(payload: DashboardPayload): string {
  const s = payload.summary
  return [
    '<div class="cards">',
    '<div class="card"><div>可见 / 全量</div><strong>' + s.visibleCount + ' / ' + s.totalCount + '</strong></div>',
    '<div class="card"><div>本轮定义 token</div><strong>' + s.toolDefinitionTokens + '</strong><div class="note">基线 ' + s.baselineTokens + ' 仅参考</div></div>',
    '<div class="card"><div>可归因节省</div><strong>' + s.savedAttributableTokens + '</strong></div>',
    '<div class="card"><div>固定成本</div><strong>' + s.fixedCostTokens + '</strong><span class="warn">不受本插件控制</span></div>',
    '</div>'
  ].join("\n")
}

function htmlRounds(rows: string[]): string {
  return [
    '<h2>逐轮</h2>',
    '<table><tr><th>turn</th><th>定义 token</th><th>可见</th><th>可归因节省</th><th>固定成本</th></tr>',
    ...rows,
    '</table>'
  ].join("\n")
}

function htmlTools(rows: string[]): string {
  return [
    '<h2>工具明细</h2>',
    '<table><tr><th>工具</th><th>状态</th><th>成本类别</th><th>调用</th><th>token</th></tr>',
    ...rows,
    '</table>',
    '<p class="note">' + DASHBOARD_FOOTNOTE + '</p>',
    '<p class="note">提示：浏览器打印为 PDF（服务端无 canvas，不实现 PNG 导出）.</p>',
  ].join("\n")
}
/** 跨会话对比：两会话 summary 并排 + 逐轮 token 差值序列（只读，不合并） */
export function buildCompare(payloadA: DashboardPayload | undefined, payloadB: DashboardPayload | undefined): {
  a: DashboardPayload['summary'] | undefined
  b: DashboardPayload['summary'] | undefined
  rounds: Array<{ turn: number; tokensA: number; tokensB: number; delta: number }>
} {
  const rounds = (payloadA?.rounds ?? []).map((roundA, index) => {
    const roundB = payloadB?.rounds[index]
    const tokensA = roundA?.toolDefinitionTokens ?? 0
    const tokensB = roundB?.toolDefinitionTokens ?? 0
    return { turn: roundA?.turn ?? index + 1, tokensA, tokensB, delta: tokensA - tokensB }
  })
  return { a: payloadA?.summary, b: payloadB?.summary, rounds }
}

// ── HTTP handler（res 为最小接口：status/setHeader/end，测试可注入假 res）─────

/** handler 的 res：status 返回自身（链式 setHeader/end） */
export type DashboardResponse = {
  status(code: number): DashboardResponse
  setHeader(k: string, v: string): DashboardResponse
  end(body?: string): void
}

export type DashboardRouteDeps = {
  /** JSONL 路径（config diagnostics.path） */
  jsonlPath: string
  config: DashboardConfig & { coreTools?: string[] }
  now?: () => string
}

function sessionIdOf(req: { url?: string }): string {
  try {
    const query = String(req?.url ?? "").split("?")[1] ?? ""
    for (const pair of query.split("&")) {
      const [key, value] = pair.split("=")
      if (decodeURIComponent(key) === "sessionId") return decodeURIComponent(value ?? "")
    }
  } catch {
    /* URL 解析失败按空 sessionId 处理：readSessionRecords 返回 [] → 空态 */
  }
  return ""
}

/** GET /tool-toggle/data → JSON payload（文件缺失/为空 → { empty:true }） */
export function dataHandler(req: { url?: string }, res: DashboardResponse, deps: DashboardRouteDeps): void {
  try {
    const sessionId = sessionIdOf(req)
    const records = readSessionRecords(deps.jsonlPath, sessionId === "" ? undefined : sessionId)
    if (records.length === 0) {
      res.status(200).setHeader('Content-Type', 'application/json').end(JSON.stringify({ empty: true }))
      return
    }
    const warnings: string[] = []
    const payload = buildDashboardPayload(records, deps.config, warnings)
    for (const warning of warnings) console.warn('[dsh-tool-toggle] ' + warning)
    res.status(200).setHeader('Content-Type', 'application/json').end(JSON.stringify(payload))
  } catch (error) {
    // fail-open：数据层炸了回空态，绝不 500 打挂宿主
    res.status(200).setHeader('Content-Type', 'application/json').end(JSON.stringify({ empty: true, error: String(error) }))
  }
}
/** GET /tool-toggle/export?sessionId=&format=md|json|html → attachment 导出 */
export function exportHandler(req: { url?: string }, res: DashboardResponse, deps: DashboardRouteDeps): void {
  try {
    const sessionId = sessionIdOf(req)
    const format = new URLSearchParams(String(req?.url ?? "").split("?")[1] ?? "").get("format")
    const normalized = normalizeExportFormat(format)
    if (!normalized) {
      res.status(400).setHeader('Content-Type', 'application/json').end(JSON.stringify({ error: 'format must be md, json or html' }))
      return
    }
    const records = readSessionRecords(deps.jsonlPath, sessionId === "" ? undefined : sessionId)
    const payload = (records.length === 0 ? { ...EMPTY_PAYLOAD, meta: { ...EMPTY_PAYLOAD.meta, dataSource: 'empty' } } as DashboardPayload : buildDashboardPayload(records, deps.config)) as DashboardPayload
    const body = normalized === 'md' ? exportMarkdown(payload) : normalized === 'json' ? exportJson(payload) : exportHtml(payload)
    const ext = normalized === 'md' ? 'md' : normalized === 'json' ? 'json' : 'html'
    res.status(200).setHeader('Content-Type', normalized === 'json' ? 'application/json' : normalized === 'md' ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="tool-toggle-${sessionId || 'empty'}.${ext}"`)
    res.end(body)
  } catch (error) {
    res.status(400).setHeader('Content-Type', 'application/json').end(JSON.stringify({ error: String(error) }))
  }
}

/** GET /tool-toggle/compare?sessionA=&sessionB= → 两会话 summary 并排 + 逐轮差值 */
export function compareHandler(req: { url?: string }, res: DashboardResponse, deps: DashboardRouteDeps & { compareEnabled?: boolean }): void {
  try {
    if (deps.compareEnabled !== true) {
      res.status(404).setHeader('Content-Type', 'application/json').end(JSON.stringify({ error: 'compare disabled (diagnostics.dashboard.compareEnabled)' }))
      return
    }
    const query = new URLSearchParams(String(req?.url ?? "").split("?")[1] ?? "")
    const idA = query.get("sessionA") ?? ""
    const idB = query.get("sessionB") ?? ""
    const recordsA = readSessionRecords(deps.jsonlPath, idA === "" ? undefined : idA)
    const recordsB = readSessionRecords(deps.jsonlPath, idB === "" ? undefined : idB)
    if (recordsA.length === 0 || recordsB.length === 0) {
      res.status(200).setHeader('Content-Type', 'application/json').end(JSON.stringify({ empty: true }))
      return
    }
    const payloadA = buildDashboardPayload(recordsA, deps.config)
    const payloadB = buildDashboardPayload(recordsB, deps.config)
    res.status(200).setHeader('Content-Type', 'application/json').end(JSON.stringify(buildCompare(payloadA, payloadB)))
  } catch (error) {
    res.status(200).setHeader('Content-Type', 'application/json').end(JSON.stringify({ empty: true, error: String(error) }))
  }
}
/** GET /tool-toggle/dashboard → 独立 HTML（内联 CSS/JS，无外部依赖；只读数据） */
export function dashboardHtml(css: string, js: string): string {
  return [
    '<!doctype html>',
    '<html lang="zh">',
    htmlHead(css),
    '<body>',
    '<h1>工具 schema 节省（tool-toggle dashboard）</h1>',
    htmlCompareBar(),
    '<div id="empty" class="empty" style="display:none">诊断未开启或本会话无数据</div>',
    '<div id="cards"></div>',
    '<div class="legend">实线 = 本轮定义 token · 虚线 = 可归因节省 · 浅色带 = 固定成本地板（restrict 滤不掉）· <span id="prefix"></span></div>',
    '<div id="chart" class="chart"></div>',
    '<div class="filter-row">按成本类别筛选 <select id="costFilter"><option value="all">全部</option><option value="attributable">attributable</option><option value="own-layer">own-layer</option><option value="self-tool">self-tool</option><option value="core-floor">core-floor</option></select> <span class="warn-badge">节省口径：仅 attributable 且非 visible 的工具计入节省；own-layer 绕过 restrict，属固定成本</span></div>',
    '<div id="table"></div>',
    '<div class="tooltip" id="tooltip"></div>',
    '<p class="footnote">savedAttributableTokens 只统计继承工具被隐藏的节省；own-layer / SELF_TOOLS / core-floor 为固定成本，不计入。</p>',
    "<script>\n" + js + "\n<\/script>",
    '</body>',
    '</html>'
  ].join("\n")
}

function htmlHead(css: string): string {
  return [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>工具 schema 节省（tool-toggle）</title>',
    '<style>\n' + css + '</style>',
    '</head>'
  ].join("\n")
}

function htmlCompareBar(): string {
  return '<div class="compare-bar">对比会话 <input id="compareA" placeholder="sessionId A"> 与 <input id="compareB" placeholder="sessionId B"> <button id="compareGo">对比</button> <span class="sub">（diagnostics.dashboard.compareEnabled 开启后可用）</span></div>'
}
/** 路由分发：prefix /tool-toggle → dashboard|data|export|compare */
export function dashboardHandler(req: { url?: string; method?: string }, res: DashboardResponse, deps: DashboardRouteDeps & { compareEnabled?: boolean; css?: string; js?: string }): void {
  try {
    // dashboard.enabled=false → 整个路由不注册（Host apply 侧同样闸），直调也 404
    if (deps.config?.enabled === false) {
      res.status(404).setHeader('Content-Type', 'application/json').end(JSON.stringify({ error: 'dashboard disabled (diagnostics.dashboard.enabled)' }))
      return
    }
    const path = String(req?.url ?? "").split("?")[0]
    if (req?.method !== undefined && req?.method !== "GET") {
      res.status(405).end("method not allowed")
      return
    }
    if (path === "/tool-toggle/dashboard") {
      res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8').end(dashboardHtml(deps.css ?? DEFAULT_CSS, deps.js ?? DEFAULT_JS))
      return
    }
    if (path === "/tool-toggle/data") { dataHandler(req, res, deps); return }
    if (path === "/tool-toggle/export") { exportHandler(req, res, deps); return }
    if (path === "/tool-toggle/compare") { compareHandler(req, res, deps); return }
    res.status(404).setHeader('Content-Type', 'application/json').end(JSON.stringify({ error: 'unknown tool-toggle route' }))
  } catch (error) {
    // fail-open：路由分发炸了回 404，绝不冒泡打挂宿主
    res.status(404).end(String(error))
  }
}
/** dashboard 内联资源默认值（单文件无外部依赖） */
export const DEFAULT_CSS = ":root { color-scheme: light dark; }\n* { box-sizing: border-box; }\nbody { font-family: var(--dsw-font, system-ui, sans-serif); margin: 0; padding: 16px; color: var(--dsw-text, #222); background: var(--dsw-bg, #fff); font-size: 13px; }\nh1 { font-size: 16px; margin: 0 0 12px; }\n.cards { display: flex; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }\n.card { border: 1px solid var(--dsw-border, #ddd); border-radius: 8px; padding: 10px 14px; min-width: 170px; position: relative; background: var(--dsw-card, transparent); }\n.card .label { color: var(--dsw-muted, #666); font-size: 11px; }\n.card .value { font-size: 20px; font-weight: 700; margin: 2px 0; }\n.card .sub { color: var(--dsw-muted, #666); font-size: 11px; }\n.card .badge { position: absolute; top: 8px; right: 10px; font-size: 10px; color: var(--dsw-warn, #a00); }\n.warn-badge { color: var(--dsw-warn, #a00); font-weight: 600; font-size: 11px; }\n.breakdown { display: none; margin-top: 6px; font-size: 11px; color: var(--dsw-muted, #666); }\n.card:hover .breakdown { display: block; }\n.chart { margin: 8px 0 16px; }\n.legend { font-size: 11px; color: var(--dsw-muted, #666); margin-bottom: 4px; }\n.legend .swatch { display: inline-block; width: 18px; height: 0; border-top: 2px solid #2a7; margin: 0 4px 0 10px; }\n.legend .swatch.dashed { border-top-style: dashed; }\n.legend .swatch.band { height: 10px; border: none; background: rgba(42,119,170,0.12); border-radius: 2px; }\ntable { border-collapse: collapse; width: 100%; }\nth, td { border: 1px solid var(--dsw-border, #ddd); padding: 4px 8px; text-align: left; font-size: 12px; }\nth { cursor: pointer; user-select: none; }\nth.sorted { background: var(--dsw-accent, #eef); }\ntr.attributable-hidden td.name { color: var(--dsw-good, #2a7); }\n.filter-row { margin: 6px 0; }\n.filter-row select { font-size: 12px; padding: 2px 6px; }\n.tooltip { position: absolute; display: none; background: var(--dsw-tooltip, #222); color: var(--dsw-tooltip-text, #fff); padding: 6px 8px; border-radius: 4px; font-size: 11px; pointer-events: none; z-index: 10; max-width: 340px; }\n.empty { color: var(--dsw-muted, #666); padding: 24px 0; }\n.footnote { color: var(--dsw-muted, #666); font-size: 11px; margin-top: 14px; }\n.compare-bar { margin: 0 0 10px; display: flex; gap: 8px; align-items: center; font-size: 12px; }"

export const DEFAULT_JS = "var state = { data: null, compare: null, sortKey: \"estimatedTokens\", sortDir: -1, costFilter: \"all\" };\nfunction fmt(n) { return (n === null || n === undefined) ? \"—\" : Number(n).toLocaleString(); }\nfunction cards() {\n  var s = state.data.summary;\n  var prev = state.data.rounds.length > 1 ? state.data.rounds[state.data.rounds.length - 2].savedAttributableTokens : null;\n  var arrow = prev === null ? \"\" : (s.savedAttributableTokens >= prev ? \" ▲\" : \" ▼\");\n  var card = function (label, value, sub, badge) {\n    return \"<div class=\\\"card\\\"><div class=\\\"label\\\">\" + label + \"</div><div class=\\\"value\\\">\" + value + \"</div>\" + (sub ? \"<div class=\\\"sub\\\">\" + sub + \"</div>\" : \"\") + (badge ? \"<div class=\\\"badge\\\">\" + badge + \"</div>\" : \"\") + \"</div>\";\n  };\n  return card(\"可见 / 全量\", fmt(s.visibleCount) + \" / \" + fmt(s.totalCount), \"\")\n    + card(\"本轮定义 token\", fmt(s.toolDefinitionTokens), \"基线 \" + fmt(s.baselineTokens) + \" 仅参考，不参与差值\")\n    + card(\"可归因节省\", fmt(s.savedAttributableTokens) + arrow, \"仅 attributable 且非 visible 计入\")\n    + card(\"固定成本\", fmt(s.fixedCostTokens), \"不受本插件控制\", null)\n    + \"<div class=\\\"card\\\"><div class=\\\"label\\\">固定成本构成（悬停展开）</div><div class=\\\"value\\\">—</div>\"\n      + \"<div class=\\\"breakdown\\\">own-layer \" + fmt(s.fixedCostBreakdown.ownLayerTokens) + \"<br>self-tool \" + fmt(s.fixedCostBreakdown.selfToolsTokens) + \"<br>core-floor \" + fmt(s.fixedCostBreakdown.coreFloorTokens) + \"</div></div>\";\n}\nfunction chart() {\n  var rounds = state.data.rounds;\n  if (!rounds.length) return \"<div class=\\\"empty\\\">诊断未开启或本会话无数据</div>\";\n  var W = 720, H = 220, pad = 28;\n  var max = Math.max.apply(null, rounds.map(function (r) { return Math.max(r.toolDefinitionTokens, r.savedAttributableTokens); }).concat([1]));\n  var step = rounds.length > 1 ? (W - 2 * pad) / (rounds.length - 1) : 0;\n  var x = function (i) { return pad + i * step; };\n  var y = function (v) { return H - pad - (v / max) * (H - 2 * pad); };\n  var fixed = state.data.summary.fixedCostTokens;\n  var bandY = fixed > 0 && fixed < max ? y(fixed) : null;\n  var line = function (key, dashed) {\n    return rounds.map(function (r, i) { return (i === 0 ? \"M\" : \"L\") + x(i).toFixed(1) + \" \" + y(r[key]).toFixed(1); }).join(\" \");\n  };\n  var dots = rounds.map(function (r, i) {\n    return \"<circle class=\\\"dot\\\" data-turn=\\\"\" + r.turn + \"\\\" data-tools=\\\"\" + (r.released.join(\", \") || \"—\") + \"\\\" cx=\\\"\" + x(i).toFixed(1) + \"\\\" cy=\\\"\" + y(r.toolDefinitionTokens).toFixed(1) + \"\\\" r=\\\"3\\\">\";\n  }).join(\"\");\n  return \"<svg class=\\\"chart\\\" viewBox=\\\"0 0 \" + W + \" \" + H + \"\\\" role=\\\"img\\\">\"\n    + (bandY !== null ? \"<rect x=\\\"\" + pad + \"\\\" y=\\\"\" + bandY.toFixed(1) + \"\\\" width=\\\"\" + (W - 2 * pad) + \"\\\" height=\\\"\" + (H - pad - bandY).toFixed(1) + \"\\\" fill=\\\"rgba(42,119,170,0.10)\\\" />\" : \"\")\n    + \"<path d=\\\"\" + line(\"toolDefinitionTokens\") + \"\\\" fill=\\\"none\\\" stroke=\\\"var(--dsw-accent, #2a7)\\\" stroke-width=\\\"2\\\" />\"\n    + \"<path d=\\\"\" + line(\"savedAttributableTokens\") + \"\\\" fill=\\\"none\\\" stroke=\\\"var(--dsw-good, #2a7)\\\" stroke-width=\\\"1.5\\\" stroke-dasharray=\\\"5 4\\\" />\"\n    + dots\n    + \"</svg>\";\n}\nfunction table() {\n  var tools = state.data.tools.slice();\n  var dir = state.sortDir, key = state.sortKey;\n  tools.sort(function (a, b) { var av = a[key], bv = b[key]; return (av < bv ? -1 : av > bv ? 1 : 0) * dir; });\n  if (state.costFilter !== \"all\") tools = tools.filter(function (t) { return t.costClass === state.costFilter; });\n  var rows = tools.map(function (t) {\n    return \"<tr class=\\\"\" + (t.costClass === \"attributable\" && t.status !== \"visible\" ? \"attributable-hidden\" : \"\") + \"\\\">\"\n      + \"<td class=\\\"name\\\">\" + t.name + \"</td><td>\" + t.status + \"</td><td>\" + t.costClass + \"</td><td>\" + t.callCount + \"</td><td>\" + t.estimatedTokens + \"</td></tr>\";\n  }).join(\"\");\n  return \"<table><thead><tr><th data-key=\\\"name\\\">工具</th><th data-key=\\\"status\\\">状态</th><th data-key=\\\"costClass\\\">成本类别</th><th data-key=\\\"callCount\\\">调用</th><th data-key=\\\"estimatedTokens\\\">估算 token</th></tr></thead><tbody>\" + (rows || \"<tr><td colspan=\\\"5\\\">诊断未开启或本会话无数据</td></tr>\") + \"</tbody></table>\";\n}\nfunction render() {\n  document.getElementById(\"cards\").innerHTML = cards();\n  document.getElementById(\"chart\").innerHTML = chart();\n  document.getElementById(\"table\").innerHTML = table();\n  var s = state.data.summary;\n  document.getElementById(\"prefix\").textContent = \"前缀失效比 \" + s.prefixInvalidations + \"/\" + s.totalTurns;\n}\nfunction bind() {\n  document.querySelectorAll(\"th[data-key]\").forEach(function (th) {\n    th.addEventListener(\"click\", function () {\n      var key = th.getAttribute(\"data-key\");\n      if (state.sortKey === key) state.sortDir = -state.sortDir; else { state.sortKey = key; state.sortDir = key === \"name\" || key === \"status\" || key === \"costClass\" ? 1 : -1; }\n      render();\n    });\n  });\n  document.getElementById(\"costFilter\").addEventListener(\"change\", function () { state.costFilter = this.value; render(); });\n  document.querySelectorAll(\".dot\").forEach(function (d) {\n    d.addEventListener(\"mouseenter\", function (ev) {\n      var tip = document.getElementById(\"tooltip\");\n      tip.style.display = \"block\";\n      tip.textContent = \"turn \" + d.getAttribute(\"data-turn\") + \" · released: \" + d.getAttribute(\"data-tools\");\n      tip.style.left = (ev.clientX + 12) + \"px\"; tip.style.top = (ev.clientY + 12) + \"px\";\n    });\n    d.addEventListener(\"mouseleave\", function () { document.getElementById(\"tooltip\").style.display = \"none\"; });\n  });\n}\nfunction boot() {\n  var params = new URLSearchParams(location.search);\n  var sessionId = params.get(\"sessionId\") || \"\";\n  fetch(\"/tool-toggle/data?sessionId=\" + encodeURIComponent(sessionId))\n    .then(function (r) { return r.json(); })\n    .then(function (body) {\n      if (body && body.empty) { document.getElementById(\"empty\").style.display = \"block\"; return; }\n      state.data = body; render(); bind();\n    })\n    .catch(function () { document.getElementById(\"empty\").style.display = \"block\"; });\n}\ndocument.addEventListener(\"DOMContentLoaded\", boot);"
