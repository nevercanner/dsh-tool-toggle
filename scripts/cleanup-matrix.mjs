#!/usr/bin/env node
/**
 * 真实会话 2×2 矩阵：`dropThreshold × chainTurns`，按 turn 顺序**重放** `planCleanup`。
 *
 * 为什么不是 `cleanup-projection.mjs`：那个脚本的口径是「callCountTotal > 0 就算用过」，
 * 按轮衰减没参与判定，所以 `chainTurns 0/1` 在它上面必然同数 —— 2×2 会是假的。
 * 这里按 header 顺序逐轮重放：每轮先把「seq 早于本 header 的调用」折进 usage，再算
 * pending / chain，最后用真实 `planCleanup` 得出该轮该卸谁。同输入同输出（脚本自带断言）。
 *
 * 输入：DSH 会话日志（`session.v4.jsonl.zstd` 多帧 或 解压后的 jsonl）。
 *
 * 口径（与 `real-session-baseline.mjs` 一致，便于和阶段一数字对上）：
 *   · 死 schema = 该轮 `enabled` 里 **整段会话从未被调用** 的工具；
 *   · token 按 estimateTokens（v0.6.0 起 CJK 1.5/字 + ASCII 0.25/字），占比不受影响；
 *   · `request/header` 里 **没有 `tools` 键** 的行不计入样本 —— 这不是「0 个工具」，
 *     是「部分 header（只有 config）」。真实案例：session-0ce6e358 seq=199
 *     `reason=change` 的 header 只有 `{config}`，紧跟 model/selection 切换。
 *
 * 用法：
 *   node scripts/cleanup-matrix.mjs --session <日志> [--session <日志>] \
 *        [--drop-threshold 0.3,0.5] [--chain-turns 0,1] [--lookback 5] [--json]
 */
import { existsSync, readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { planCleanup } from '../lib/cleanup.js'
import { estimateTokens } from '../lib/tokenize.js'
import { SELF_TOOLS, DEFAULT_CORE_CANDIDATES } from '../lib/tool-catalog.js'

const CORE = DEFAULT_CORE_CANDIDATES
const PENDING_EXPIRY_TURNS = 2
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 解码 zstd：DSH 的会话文件是「一帧一次 append」，Node 的 `zstdDecompressSync` 只吃第一帧，
 *  所以按帧头 magic 切开、逐帧同步解码。切错（magic 恰好出现在压缩数据内部）会解码失败 ——
 *  那时如实报错，不猜。 */
export function readLogText(path) {
  const buf = readFileSync(path)
  if (!path.endsWith(".zstd")) return buf.toString("utf8")
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] && buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]) starts.push(i)
  }
  if (starts.length === 0) throw new Error("不是 zstd 文件，也没有找到帧头")
  const parts = []
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : buf.length
    try {
      parts.push(zstdDecompressSync(buf.subarray(start, end)).toString("utf8"))
    } catch (error) {
      throw new Error(`zstd 帧解码失败（offset=${start}）：${String(error)}。若帧头 magic 出现在压缩数据内部，请先解压成 jsonl 再传入`)
    }
  }
  return parts.join("")
}

/** 从会话文本里抽 header 行 / 调用 / 结果 / turn 编号 */
export function collectSession(text) {
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* 半截行忽略 */ }
  }
  const turnStarts = []
  const userTexts = []
  const headers = []
  const calls = []
  const resultOf = new Map()
  let skippedHeaders = 0
  let totalHeaders = 0
  for (const event of events) {
    const type = event?.type
    if (type === 'user/message') {
      const content = event?.data?.message?.content ?? event?.data?.content
      const text = Array.isArray(content)
        ? content.map((part) => (typeof part === 'string' ? part : String(part?.text ?? ''))).join(' ')
        : String(content ?? '')
      if (text.trim()) userTexts.push({ seq: Number(event.seq), text: text.slice(0, 400) })
    } else if (type === 'turn/start') turnStarts.push({ seq: Number(event.seq), turn: Number(event?.data?.turn ?? 0) })
    else if (type === 'tool/call') {
      calls.push({
        seq: Number(event.seq),
        callId: String(event?.data?.callId ?? ''),
        name: String(event?.data?.name ?? ''),
        turn: Number(event?.data?.turn ?? 0),
      })
    } else if (type === 'tool/result') {
      const data = event?.data ?? {}
      const callId = String(data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId ?? '')
      if (callId && !resultOf.has(callId)) resultOf.set(callId, Number(event.seq))
    } else if (type === 'request/header') {
      totalHeaders += 1
      const data = event?.data ?? {}
      const header = data?.header ?? {}
      const tools = Array.isArray(header.tools) ? header.tools : Array.isArray(data.tools) ? data.tools : null
      if (!tools) { skippedHeaders += 1; continue }
      const seq = Number(event.seq)
      let turn = 0
      for (const start of turnStarts) { if (start.seq <= seq) turn = start.turn; else break }
      headers.push({
        seq,
        turn: turn > 0 ? turn : null,
        reason: String(data.reason ?? ''),
        tools: tools.map((definition) => ({
          name: String(definition?.name ?? definition?.function?.name ?? ''),
          description: String(definition?.description ?? definition?.function?.description ?? ''),
          tokens: estimateTokens(definition),
        })).filter((tool) => tool.name !== ''),
      })
    }
  }
  for (const call of calls) call.resultSeq = resultOf.get(call.callId)
  return { headers, calls, userTexts, skippedHeaders, totalHeaders }
}

/** 单格：按 header 顺序重放 */
export function runCell(session, { dropThreshold, chainTurns, lookbackTurns = 5, chainAutoTurns = 0 }) {
  const usage = new Map()
  const perHeader = []
  let cursor = -1
  const callCountTotal = new Map()
  for (const call of session.calls) callCountTotal.set(call.name, (callCountTotal.get(call.name) ?? 0) + 1)

  for (const header of session.headers) {
    // 1) usage：只折进 seq 早于本 header 的调用（与运行期 logCursor 同向）
    for (const call of session.calls) {
      if (call.seq >= header.seq || call.seq <= cursor) continue
      const entry = usage.get(call.name) ?? { count: 0, lastUsedTurn: undefined }
      entry.count += 1
      if (call.turn > 0) entry.lastUsedTurn = call.turn
      usage.set(call.name, entry)
    }
    cursor = Math.max(cursor, Number(session.calls.filter((c) => c.seq < header.seq).at(-1)?.seq ?? cursor))

    const turn = header.turn ?? 1
    // 2) pending：已发出、结果没回来的调用（驻留期外的不再保护）
    const pending = [...new Set(session.calls
      .filter((call) => call.resultSeq === undefined && call.turn > 0 && turn - call.turn <= PENDING_EXPIRY_TURNS && turn >= call.turn)
      .map((call) => call.name))]
    // 3) chain：上一轮 / 本轮的调用（chainTurns=0 时为空 —— 2×2 的变量）。
    //    chainAutoTurns>0：前 N 轮不启用 chain（模拟「turns ≥ N 才自动开 chain」的
    //    运行时推荐——state.turns 代理 header 轮次），N 轮起才按 chainTurns 保护。
    const useChain = chainAutoTurns <= 0 || turn >= chainAutoTurns
    const chain = useChain && chainTurns > 0
      ? [...new Set(session.calls.filter((call) => call.turn > 0 && turn - call.turn <= chainTurns && call.turn <= turn).map((call) => call.name))]
      : []

    const query = session.userTexts.filter((item) => item.seq < header.seq).at(-1)?.text ?? ''
    const result = planCleanup({
      candidates: header.tools.map((tool) => ({ name: tool.name, description: tool.description })),
      core: CORE,
      protectCore: false,
      coreGrace: 0.5,
      pinned: [],
      explicit: [],
      pending,
      chain,
      turn,
      lookbackTurns,
      dropThreshold,
      usage: Object.fromEntries(usage),
      query,
    })
    const dropped = new Set(result.drop)
    const enabled = header.tools.filter((tool) => !dropped.has(tool.name))
    const tokens = enabled.reduce((sum, tool) => sum + tool.tokens, 0)
    const dead = enabled.filter((tool) => (callCountTotal.get(tool.name) ?? 0) === 0)
    const nonCore = enabled.filter((tool) => !CORE.includes(tool.name))
    const deadNonCore = nonCore.filter((tool) => (callCountTotal.get(tool.name) ?? 0) === 0)
    perHeader.push({
      seq: header.seq,
      turn,
      reason: header.reason,
      tools: header.tools.length,
      enabled: enabled.length,
      tokens,
      dead: dead.length,
      deadTokens: dead.reduce((sum, tool) => sum + tool.tokens, 0),
      nonCore: nonCore.length,
      deadNonCore: deadNonCore.length,
      deadNonCoreTokens: deadNonCore.reduce((sum, tool) => sum + tool.tokens, 0),
      dropped: [...dropped].sort(),
      /** 本 header 的 MCP 工具数与其中被卸的数（排除「MCP 临时接入」这个混淆项） */
      mcp: header.tools.filter((tool) => tool.name.startsWith("mcp__")).length,
      droppedMcp: header.tools.filter((tool) => tool.name.startsWith("mcp__") && dropped.has(tool.name)).length,
      reasons: result.decisions.reduce((acc, decision) => {
        acc[decision.reason] = (acc[decision.reason] ?? 0) + 1
        return acc
      }, {}),
    })
  }

  const last = perHeader.at(-1)
  const reasonTotals = {}
  for (const row of perHeader) for (const [reason, count] of Object.entries(row.reasons)) reasonTotals[reason] = (reasonTotals[reason] ?? 0) + count
  const droppedNames = new Set()
  for (const row of perHeader) for (const name of row.dropped) droppedNames.add(name)
  return {
    dropThreshold,
    chainTurns,
    chainAutoTurns,
    requests: perHeader.length,
    tokens: perHeader.reduce((sum, row) => sum + row.tokens, 0),
    finalDeadRatio: last ? last.dead / Math.max(1, last.enabled) : 0,
    meanDeadRatio: perHeader.length === 0 ? 0 : perHeader.reduce((sum, row) => sum + row.dead / Math.max(1, row.enabled), 0) / perHeader.length,
    finalMcp: last ? last.mcp : 0,
    finalMcpDropped: last ? last.droppedMcp : 0,
    finalDeadNonCoreRatio: last ? last.deadNonCore / Math.max(1, last.nonCore) : 0,
    meanDeadNonCoreRatio: perHeader.length === 0 ? 0 : perHeader.reduce((sum, row) => sum + row.deadNonCore / Math.max(1, row.nonCore), 0) / perHeader.length,
    avgTokens: perHeader.length === 0 ? 0 : perHeader.reduce((sum, row) => sum + row.tokens, 0) / perHeader.length,
    droppedTools: droppedNames.size,
    reasons: reasonTotals,
    perHeader,
  }
}

/** 清理前基线：不做任何卸载，只是把每个 header 的工具全量算进来 */
export function baselineOf(session) {
  const callCountTotal = new Map()
  for (const call of session.calls) callCountTotal.set(call.name, (callCountTotal.get(call.name) ?? 0) + 1)
  const rows = session.headers.map((header) => {
    const dead = header.tools.filter((tool) => (callCountTotal.get(tool.name) ?? 0) === 0)
    const nonCore = header.tools.filter((tool) => !CORE.includes(tool.name))
    const deadNonCore = nonCore.filter((tool) => (callCountTotal.get(tool.name) ?? 0) === 0)
    return {
      seq: header.seq,
      tools: header.tools.length,
      tokens: header.tools.reduce((sum, tool) => sum + tool.tokens, 0),
      dead: dead.length,
      deadTokens: dead.reduce((sum, tool) => sum + tool.tokens, 0),
      nonCore: nonCore.length,
      deadNonCore: deadNonCore.length,
      deadNonCoreTokens: deadNonCore.reduce((sum, tool) => sum + tool.tokens, 0),
    }
  })
  const last = rows.at(-1)
  return {
    requests: rows.length,
    tools: last?.tools ?? 0,
    tokens: rows.reduce((sum, row) => sum + row.tokens, 0),
    avgTokens: rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.tokens, 0) / rows.length,
    finalDeadRatio: last ? last.dead / Math.max(1, last.tools) : 0,
    meanDeadRatio: rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.dead / Math.max(1, row.tools), 0) / rows.length,
    finalDeadNonCoreRatio: last ? last.deadNonCore / Math.max(1, last.nonCore) : 0,
    meanDeadNonCoreRatio: rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.deadNonCore / Math.max(1, row.nonCore), 0) / rows.length,
  }
}

const fmt = (value) => `${(value * 100).toFixed(2)}%`

function parseList(value, fallback) {
  const list = String(value ?? '').split(',').map((item) => Number(item.trim())).filter((item) => Number.isFinite(item))
  return list.length > 0 ? list : fallback
}

function main(argv) {
  const sessions = []
  let thresholds = [0.3, 0.5]
  let chains = [0, 1]
  let lookback = 5
  let chainAutoTurns = 0
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--session' || arg === '-s') sessions.push(argv[++i])
    else if (arg === '--drop-threshold') thresholds = parseList(argv[++i], thresholds)
    else if (arg === '--chain-turns') chains = parseList(argv[++i], chains)
    else if (arg === '--lookback') lookback = Number(argv[++i])
    else if (arg === '--chain-auto-turns') chainAutoTurns = Number(argv[++i])
    else if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/cleanup-matrix.mjs --session <file> [--session <file>] [--drop-threshold 0.3,0.5] [--chain-turns 0,1] [--chain-auto-turns 30] [--lookback 5] [--json]')
      return 0
    } else { console.error(`未知参数：${arg}`); return 2 }
  }
  if (sessions.length === 0) { console.error('至少给一个 --session <会话日志>'); return 2 }

  const report = []
  for (const path of sessions) {
    if (!existsSync(path)) { console.error(`找不到会话日志：${path}`); return 2 }
    const session = collectSession(readLogText(path))
    const cells = []
    for (const dropThreshold of thresholds) {
      for (const chainTurns of chains) {
        const cell = runCell(session, { dropThreshold, chainTurns, lookbackTurns: lookback, chainAutoTurns })
        // 断言一：同输入同输出（纯函数复跑）
        const again = runCell(session, { dropThreshold, chainTurns, lookbackTurns: lookback, chainAutoTurns })
        if (JSON.stringify(cell) !== JSON.stringify(again)) throw new Error(`非确定性：${path} ${dropThreshold}/${chainTurns}`)
        cells.push(cell)
      }
    }
    // 断言二：chain 只能**增加**保护 —— 每个 header 上 dropped(chainTurns=1) ⊆ dropped(chainTurns=0)。
    // 反过来（chain=0 少卸了某个工具）说明 chain 判定没起作用的路径上冒出了别的东西，要停下来看。
    const nameOf = (cell) => cell;
    void nameOf;
    for (const threshold of thresholds) {
      const withChain = cells.find((cell) => cell.dropThreshold === threshold && cell.chainTurns === 1);
      const noChain = cells.find((cell) => cell.dropThreshold === threshold && cell.chainTurns === 0);
      if (!withChain || !noChain) continue; // 只跑了一条 chain（如 --chain-turns 2）时无从配对，跳过而不是崩
      withChain.perHeader.forEach((row, index) => {
        const other = noChain.perHeader[index];
        if (!other) throw new Error(`行列数不一致：${path} ${threshold}`);
        for (const name of row.dropped) {
          if (!other.dropped.includes(name)) {
            throw new Error(`chainTurns=1 卸了 ${name} 而 chainTurns=0 没卸（${path} ${threshold} header#${index}）：chain 只应增加保护，不该减少`);
          }
        }
      });
    }
    report.push({ path, ...session, baseline: baselineOf(session), cells })
  }

  if (json) {
    console.log(JSON.stringify(report.map((entry) => ({
      path: entry.path,
      headers: entry.headers.length,
      skippedHeaders: entry.skippedHeaders,
      totalHeaders: entry.totalHeaders,
      baseline: entry.baseline,
      cells: entry.cells.map((cell) => ({
        dropThreshold: cell.dropThreshold,
        chainTurns: cell.chainTurns,
        chainAutoTurns: cell.chainAutoTurns,
        requests: cell.requests,
        tokens: cell.tokens,
        finalDeadRatio: cell.finalDeadRatio,
        meanDeadRatio: cell.meanDeadRatio,
        avgTokens: cell.avgTokens,
        finalDeadNonCoreRatio: cell.finalDeadNonCoreRatio,
        meanDeadNonCoreRatio: cell.meanDeadNonCoreRatio,
        droppedTools: cell.droppedTools,
        finalMcp: cell.finalMcp,
        finalMcpDropped: cell.finalMcpDropped,
        reasons: cell.reasons,
      })),
    })), null, 2))
    return 0
  }

  for (const entry of report) {
    console.log(`\n会话 ${entry.path.split(/[\\/]/).slice(-2, -1)[0] ?? entry.path}`)
    console.log(`  header ${entry.headers.length} 条（跳过无 tools 的部分 header ${entry.skippedHeaders}/${entry.totalHeaders}）`)
    console.log(`  清理前（全量）：token/请求 ${Math.round(entry.baseline.avgTokens)} · 非core死(末轮) ${fmt(entry.baseline.finalDeadNonCoreRatio)} · 非core死(平均) ${fmt(entry.baseline.meanDeadNonCoreRatio)} · 全量死(末轮) ${fmt(entry.baseline.finalDeadRatio)}（${entry.baseline.tools} 个工具）`)
    console.log(`  ${'dropThreshold'.padEnd(14)}${'chainTurns'.padEnd(12)}${'请求数'.padEnd(8)}${'token/请求'.padEnd(12)}${'末轮死 schema'.padEnd(16)}${'死(平均)'.padEnd(16)}${'卸载工具数'.padEnd(12)}reason 分布`)
    for (const cell of entry.cells) {
      const reasons = Object.entries(cell.reasons).map(([reason, count]) => `${reason}=${count}`).join(' ')
      console.log(`  ${String(cell.dropThreshold).padEnd(14)}${String(cell.chainTurns).padEnd(12)}${String(cell.requests).padEnd(8)}${String(Math.round(cell.avgTokens)).padEnd(12)}${fmt(cell.finalDeadNonCoreRatio).padEnd(16)}${fmt(cell.meanDeadNonCoreRatio).padEnd(16)}${String(cell.droppedTools).padEnd(12)}${reasons}`)
    }
  }
  return 0
}

const invokedDirectly = Boolean(process.argv[1]) && process.argv[1].replace(/\\/g, '/').endsWith('scripts/cleanup-matrix.mjs')
if (invokedDirectly) process.exitCode = main(process.argv.slice(2))
