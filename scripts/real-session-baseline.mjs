#!/usr/bin/env node
/**
 * 从落盘会话重建「当时的工具定义基线」，输出与 diagnostics/tool-usage.jsonl 同构的记录。
 *
 * 为什么需要：真实会话没开诊断埋点，但 `request/header` 事件里存着当时真正发给模型的
 * 完整工具定义数组 —— 这就是基线，不用重跑会话。`callCounts` / `calledThisTurn` 从
 * `tool/call` 补。
 *
 * 编号口径（阶段三一切 turn 判定的唯一来源）：
 *  - `turn/start` 的 `turn` 是本会话的原始编号；`tool/call` 自带同一套编号；
 *  - `request/header` 自己没有 turn，按 `seq` 归到「前一条 turn/start」；
 *  - fork 会话的 turn 可能从父会话的 37 开始 —— **照原样使用，不重编号**，
 *    重编号会让 `tool/call.turn` 与窗口脱钩；
 *  - 只有日志完全没有 `turn/start`（老格式）才按出现顺序重编号，属兜底路径。
 *
 * 用法：
 *   node scripts/real-session-baseline.mjs                       # 取最近一个会话
 *   node scripts/real-session-baseline.mjs --session <文件|目录> [--out <jsonl>] [--stdout]
 *
 * 无宿主依赖：只 import 零依赖模块，故可在裸 Node（≥22.18，靠类型擦除）里跑。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { SELF_TOOLS, DEFAULT_CONTEXT_TOOLS } from '../src/tool-catalog.ts'
import { estimateTokens, TOKEN_ESTIMATOR } from '../src/tokenize.ts'

/** zstd 帧头 magic（28 B5 2F FD）：宿主把会话按帧落盘，每批事件一帧 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 会话事件文件的可读形态，三种扩展名按优先级取：
 * `.jsonl.zstd.jsonl`（旧宿主）→ `.jsonl`（裸）→ `.jsonl.zstd`（当前宿主，每批事件一帧 zstd）
 */
export function pickLogFile(target) {
  const path = resolve(target)
  const info = statSync(path)
  if (info.isFile()) return path
  const names = readdirSync(path)
  const preferred = names.find((name) => name.endsWith('.jsonl.zstd.jsonl'))
    ?? names.find((name) => name.endsWith('.jsonl'))
    ?? names.find((name) => name.endsWith('.jsonl.zstd'))
  if (!preferred) throw new Error(`no *.jsonl in ${path}`)
  return join(path, preferred)
}

/** 多帧 zstd → JSONL 文本：按 magic 切帧，逐帧独立解压（帧间互不依赖，可并行） */
export function readZstdFrames(raw) {
  const frames = []
  let start = 0
  for (;;) {
    const idx = raw.indexOf(ZSTD_MAGIC, start)
    if (idx === -1) break
    const next = raw.indexOf(ZSTD_MAGIC, idx + ZSTD_MAGIC.length)
    const end = next === -1 ? raw.length : next
    frames.push(zstdDecompressSync(raw.subarray(idx, end)).toString('utf8'))
    start = end
  }
  if (frames.length === 0) throw new Error('zstd file contains no frames (bad magic or empty)')
  return frames.join('\n')
}

/** 落盘会话的可读文本：`.jsonl` 直接读；`.jsonl.zstd` 按帧解压 */
export function readEventsFromFile(file) {
  if (file.endsWith('.zstd')) return readZstdFrames(readFileSync(file))
  return readFileSync(file, 'utf8')
}

/** 读 JSONL，跳过无法解析的行（落盘尾部可能被截断） */
export function readEvents(text) {
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const event = JSON.parse(trimmed)
      if (event && typeof event === 'object' && typeof event.type === 'string') events.push(event)
    } catch {
      // 截断的尾行：跳过，不中断整份分析
    }
  }
  events.sort((left, right) => Number(left.seq ?? 0) - Number(right.seq ?? 0))
  return events
}

const toolName = (definition) => String(definition?.name ?? '')

/**
 * 纯函数：一份事件数组 → 基线与统计。CLI 与测试共用同一个入口。
 * 返回 { rows, summary, warnings }。
 */
export function analyzeSession(events, options = {}) {
  const warnings = []
  const turnStarts = []
  const headers = []
  const calls = []
  const results = new Map() // callId → { resultSeq, rewrites: number[], name }

  for (const event of events) {
    const seq = Number(event.seq ?? 0)
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      turnStarts.push({ seq, turn: Number(data.turn ?? 0) })
    } else if (event.type === 'request/header') {
      headers.push({ seq, tools: Array.isArray(data.header?.tools) ? data.header.tools : [] })
    } else if (event.type === 'tool/call') {
      calls.push({ seq, callId: String(data.callId ?? ''), name: String(data.name ?? ''), turn: Number(data.turn ?? 0) })
    } else if (event.type === 'tool/result') {
      const message = data.message ?? {}
      const callId = String(message.toolCallId ?? message.source?.callId ?? data.callId ?? '')
      if (!callId) continue
      const known = results.get(callId)
      if (!known) results.set(callId, { resultSeq: seq, rewrites: [] })
      else known.rewrites.push(seq)
    }
  }

  // ── turn 归属：一套编号，三种来源 ───────────────────────────────
  const firstTurn = turnStarts.length > 0 ? turnStarts[0].turn : null
  const turnSourceCount = { 'turn/start': 0, 'header-fallback': 0, renumbered: 0 }
  const rowTurn = (headerSeq) => {
    if (turnStarts.length === 0) return { turn: null, source: 'renumbered' }
    let active = null
    for (const start of turnStarts) {
      if (start.seq <= headerSeq) active = start.turn
      else break
    }
    if (active === null) {
      // header 早于首个 turn/start：取首轮编号并留痕，绝不静默取 0/undefined
      warnings.push(`header-before-first-turn: seq=${headerSeq} turn=${firstTurn} (no preceding turn/start)`)
      return { turn: firstTurn, source: 'header-fallback' }
    }
    return { turn: active, source: 'turn/start' }
  }

  const forkDetected = firstTurn !== null && firstTurn !== 1
  if (forkDetected) warnings.push(`fork-detected firstTurn=${firstTurn} (turn kept as-is, self-consistent)`)

  // ── 逐条 header 出基线 ─────────────────────────────────────────
  const rows = []
  let deadSchemaDenominatorTotal = 0
  let toolDefinitionTokensTotal = 0
  let selfToolsExcludedTotal = 0
  const sampleRows = Math.max(0, Number(options.sampleRows ?? 3))

  for (const [index, header] of headers.entries()) {
    const tools = header.tools
    const names = tools.map(toolName)
    const { turn, source } = rowTurn(header.seq)
    turnSourceCount[source] += 1

    const external = tools.filter(
      (definition) => !SELF_TOOLS.includes(toolName(definition)) && !DEFAULT_CONTEXT_TOOLS.includes(toolName(definition)),
    )
    const total = estimateTokens(tools)
    const denominator = estimateTokens(external)
    toolDefinitionTokensTotal += total
    deadSchemaDenominatorTotal += denominator
    selfToolsExcludedTotal += tools.length - external.length

    const seen = calls.filter((call) => call.seq < header.seq)
    const callCounts = {}
    for (const call of seen) callCounts[call.name] = (callCounts[call.name] ?? 0) + 1
    const calledThisTurn = [...new Set(seen.filter((call) => turn !== null && call.turn === turn).map((call) => call.name))]

    const row = {
      gen: 'baseline',
      turnSource: source,
      turn,
      tools: tools.length,
      toolDefinitionTokens: total,
      deadSchemaDenominator: denominator,
      selfToolsExcluded: tools.length - external.length,
      calledThisTurn,
      callCounts,
      keys: names,
      estimator: TOKEN_ESTIMATOR,
    }
    if (index < sampleRows) {
      // 样例覆盖「本行 turn ≤ 当前轮」的调用：本轮的 call/result 配对正是 expiry 要复用的东西，
      // 只取 header 之前的会让本轮调用永远进不了样例。
      const sampled = turn === null ? seen : calls.filter((call) => call.turn > 0 && call.turn <= turn)
      row.callsSample = sampled.map((call) => {
        const result = call.callId ? results.get(call.callId) : undefined
        return {
          callId: call.callId,
          name: call.name,
          turn: call.turn,
          resultSeq: result?.resultSeq ?? null,
          rewriteSeq: result?.rewrites.at(-1) ?? null,
        }
      })
    }
    rows.push(row)
  }

  // ── 汇总：死 schema / 配对健康度 ────────────────────────────────
  const calledNames = new Set(calls.map((call) => call.name))
  const lastHeader = headers.at(-1)
  const lastTools = lastHeader ? lastHeader.tools : []
  const lastRow = rows.at(-1)
  let deadTokens = 0
  let liveTokens = 0
  const deadSchemas = []
  for (const definition of lastTools) {
    const name = toolName(definition)
    // 内部开关工具不进分母（与 diagnostics 同口径）
    if (SELF_TOOLS.includes(name) || DEFAULT_CONTEXT_TOOLS.includes(name)) continue
    const tokens = estimateTokens(definition)
    if (calledNames.has(name)) liveTokens += tokens
    else {
      deadTokens += tokens
      deadSchemas.push({ name, tokens })
    }
  }
  deadSchemas.sort((left, right) => right.tokens - left.tokens)

  const callIds = new Set(calls.map((call) => call.callId).filter(Boolean))
  const orphanResults = [...results.keys()].filter((callId) => !callIds.has(callId)).length
  const callsWithoutResult = [...callIds].filter((callId) => !results.has(callId)).length
  const resultDuplicates = [...results.values()].filter((entry) => entry.rewrites.length > 0).length

  const summary = {
    requests: rows.length,
    events: events.length,
    calls: calls.length,
    distinctCallIds: callIds.size,
    results: [...results.values()].reduce((sum, entry) => sum + 1 + entry.rewrites.length, 0),
    resultDuplicates,
    orphanResults,
    callsWithoutResult,
    toolDefinitionTokensTotal,
    deadSchemaDenominator: deadSchemaDenominatorTotal,
    selfToolsExcluded: selfToolsExcludedTotal,
    lastHeader: {
      tools: lastTools.length,
      // 分母只减「末行自己排除的」内部工具（自工具 + 上下文工具），
      // 不能用全量 selfToolsExcluded 合计——多行 header 时会把历史行的排除数也减掉，算出负分母
      selfExcluded: lastRow ? lastRow.selfToolsExcluded : 0,
      deadSchemas: deadSchemas.length,
      deadTokens,
      liveTokens,
      deadRatio: deadTokens + liveTokens > 0 ? deadTokens / (deadTokens + liveTokens) : 0,
    },
    deadSchemas,
    turnSource: turnSourceCount,
    forkDetected,
    firstTurn,
    estimator: TOKEN_ESTIMATOR,
  }
  return { rows, summary, warnings }
}

/** 最近的会话日志（无 --session 时的默认值） */
export function defaultSessionPath() {
  const root = join(homedir(), '.dsh', 'sessions')
  if (!existsSync(root)) throw new Error(`no sessions dir: ${root}`)
  const candidates = []
  const walk = (dir, depth) => {
    if (depth > 3) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path, depth + 1)
      else if ((entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd')) && entry.name.startsWith('session')) {
        candidates.push({ path, mtime: statSync(path).mtimeMs })
      }
    }
  }
  walk(root, 0)
  candidates.sort((left, right) => right.mtime - left.mtime)
  if (candidates.length === 0) throw new Error(`no session logs under ${root}`)
  return candidates[0].path
}

function formatSummary(result, source) {
  const { summary } = result
  const pct = (value) => `${(value * 100).toFixed(2)}%`
  const lines = []
  lines.push(`session: ${source}`)
  lines.push(`estimator: ${summary.estimator}   events: ${summary.events}   requests(header): ${summary.requests}   tool/call: ${summary.calls}`)
  lines.push('')
  lines.push('turn#      tools  tokens  denominator  selfExcl  turnSource')
  for (const row of result.rows) {
    lines.push(
      `${String(row.turn ?? '-').padStart(5)}  ${String(row.tools).padStart(6)}  ${String(row.toolDefinitionTokens).padStart(6)}  ${String(row.deadSchemaDenominator).padStart(11)}  ${String(row.selfToolsExcluded).padStart(8)}  ${row.turnSource}`,
    )
  }
  lines.push('')
  lines.push(`turnSource 分布: turn/start=${summary.turnSource['turn/start']} header-fallback=${summary.turnSource['header-fallback']} renumbered=${summary.turnSource.renumbered}`)
  lines.push(`配对健康度: resultDuplicates=${summary.resultDuplicates} orphanResults=${summary.orphanResults} callsWithoutResult=${summary.callsWithoutResult}`)
  lines.push(`token 合计: 全量 ${summary.toolDefinitionTokensTotal} / 可比分母 ${summary.deadSchemaDenominator} / 排除内部工具 ${summary.selfToolsExcluded} 个`)
  lines.push('')
  lines.push(`最后一个 header 的死 schema: ${summary.lastHeader.deadSchemas}/${summary.lastHeader.tools - summary.lastHeader.selfExcluded} = ${pct(summary.lastHeader.deadRatio)}`)
  lines.push('按 token 排序（前 10）：')
  for (const entry of summary.deadSchemas.slice(0, 10)) lines.push(`  ${String(entry.tokens).padStart(6)}  ${entry.name}`)
  if (result.warnings.length > 0) {
    lines.push('')
    for (const warning of result.warnings) lines.push(`warn: ${warning}`)
  }
  return lines.join('\n')
}

function main(argv) {
  const options = { session: null, out: null, stdout: false, sampleRows: 3 }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--session') options.session = argv[++index]
    else if (arg === '--out') options.out = argv[++index]
    else if (arg === '--stdout') options.stdout = true
    else if (arg === '--sample-rows') options.sampleRows = Number(argv[++index])
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/real-session-baseline.mjs [--session <file|dir>] [--out <jsonl>] [--stdout] [--sample-rows N]')
      return 0
    }
  }
  const file = options.session ? pickLogFile(options.session) : defaultSessionPath()
  const events = readEvents(readEventsFromFile(file))
  const result = analyzeSession(events, { sampleRows: options.sampleRows })

  if (options.stdout) for (const row of result.rows) console.log(JSON.stringify(row))
  console.log(formatSummary(result, basename(file)))

  const out = options.out ?? join(process.cwd(), 'diagnostics', 'real-session-baseline.jsonl')
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${result.rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
  console.log(`\nrows → ${out}`)
  return 0
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = main(process.argv.slice(2))
