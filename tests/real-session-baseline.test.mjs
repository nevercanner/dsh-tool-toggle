#!/usr/bin/env node
/**
 * real-session-baseline 的契约测试。
 *
 * 覆盖三类「本次真实会话没触发、但换个会话就会踩」的路径，外加一条真实样本回归：
 *  - R1 header 早于首个 turn/start → 取首轮编号 + 留痕，不静默取 0/undefined
 *  - R2 fork 会话（turn 从 37 起）→ 照原样使用，不重编号
 *  - R3 内部开关工具不进分母（与 diagnostics 同口径）
 *  - R4 折叠重写（同一 callId 两份 result）→ resultSeq 记首次、rewriteSeq 记二次
 *  - R5 result 的 call 不在本会话（fork 跨会话）→ orphanResults 可见
 *  - R6 真实 51 轮会话（存在才跑）：13 行、6 对重写、0 orphan
 */
import { existsSync, readFileSync } from 'node:fs'
import { globSync } from 'node:fs'
import { analyzeSession, readEvents } from '../scripts/real-session-baseline.mjs'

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

/** 事件构造器：seq 自增，便于按顺序写用例 */
const build = (specs) => {
  let seq = 0
  return specs.map((spec) => ({ seq: seq++, type: spec[0], data: spec[1] ?? {} }))
}
const tools = (...names) => names.map((name) => ({ name, description: `${name} tool`, parameters: { type: 'object', properties: {} } }))
const headerEvent = (list) => ['request/header', { header: { tools: list }, reason: 'test' }]
const callEvent = (callId, name, turn) => ['tool/call', { callId, name, turn, step: 1, arguments: {} }]
const resultEvent = (callId, turn, text = 'ok') => ['tool/result', { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] }, turn, step: 1 }]

// ── R1：header 早于首个 turn/start ─────────────────────────────────────
{
  const events = build([headerEvent(tools('read')), ['turn/start', { turn: 1 }], headerEvent(tools('read'))])
  const { rows, warnings } = analyzeSession(events)
  check('R1 header 早于首个 turn/start：取首轮编号且标 header-fallback', rows[0].turn === 1 && rows[0].turnSource === 'header-fallback', `turn=${rows[0].turn} source=${rows[0].turnSource}`)
  check('R1b 兜底留痕，不静默', warnings.some((line) => line.startsWith('header-before-first-turn: seq=0')), warnings[0] ?? 'no warn')
  check('R1c 后续 header 恢复正常归属', rows[1].turn === 1 && rows[1].turnSource === 'turn/start', `turn=${rows[1].turn} source=${rows[1].turnSource}`)
}

// ── R2：fork 会话 turn 从 37 起，不重编号 ───────────────────────────────
{
  const events = build([
    ['turn/start', { turn: 37 }],
    headerEvent(tools('read', 'pwsh')),
    callEvent('c1', 'read', 37),
    ['turn/start', { turn: 38 }],
    headerEvent(tools('read', 'pwsh')),
  ])
  const { rows, summary } = analyzeSession(events)
  check('R2 fork 会话 turn 照原样（37/38），不重编号', rows[0].turn === 37 && rows[1].turn === 38, `turns=${rows.map((row) => row.turn).join(',')}`)
  check('R2b fork 被显式标记而不是静默沿用', summary.forkDetected === true && summary.firstTurn === 37, `forkDetected=${summary.forkDetected} firstTurn=${summary.firstTurn}`)
  check('R2c 全部 header 来源都是 turn/start（未走兜底/重编号）', summary.turnSource['turn/start'] === 2 && summary.turnSource.renumbered === 0, JSON.stringify(summary.turnSource))
}

// ── R3：内部开关工具不进分母 ──────────────────────────────────────────
{
  const events = build([['turn/start', { turn: 1 }], headerEvent(tools('read', 'tool_permission', 'tool_toggle', 'pwsh'))])
  const { rows, summary } = analyzeSession(events)
  check('R3 内部开关工具被排除出可比分母', rows[0].selfToolsExcluded === 2 && rows[0].deadSchemaDenominator < rows[0].toolDefinitionTokens, `self=${rows[0].selfToolsExcluded} denom=${rows[0].deadSchemaDenominator} total=${rows[0].toolDefinitionTokens}`)
  check('R3b 死 schema 名单不含内部工具', summary.deadSchemas.every((entry) => !entry.name.startsWith('tool_')), summary.deadSchemas.map((entry) => entry.name).join(','))
  check('R3c 全量口径保留实际发出的定义 token', summary.toolDefinitionTokensTotal > summary.deadSchemaDenominator || rows[0].selfToolsExcluded === 0, `total=${summary.toolDefinitionTokensTotal} denom=${summary.deadSchemaDenominator}`)
}

// ── R4：折叠重写（同一 callId 两份 result）──────────────────────────────
{
  const events = build([
    ['turn/start', { turn: 1 }],
    headerEvent(tools('read', 'pwsh')),
    callEvent('call_a', 'read', 1),
    resultEvent('call_a', 1, 'full result payload'),
    resultEvent('call_a', 1, 'trimmed'),
    ['turn/start', { turn: 2 }],
    headerEvent(tools('read', 'pwsh')),
  ])
  const { rows, summary } = analyzeSession(events, { sampleRows: 3 })
  const sample = rows[1].callsSample.find((entry) => entry.callId === 'call_a')
  check('R4 同一 callId 两份 result 记为 resultDuplicates（不是 orphan）', summary.resultDuplicates === 1 && summary.orphanResults === 0, `dup=${summary.resultDuplicates} orphan=${summary.orphanResults}`)
  check('R4b resultSeq 记首次到达，rewriteSeq 记折叠重写', sample.resultSeq === 3 && sample.rewriteSeq === 4, `resultSeq=${sample.resultSeq} rewriteSeq=${sample.rewriteSeq}`)
  check('R4c 有 call 有 result，不计 callsWithoutResult', summary.callsWithoutResult === 0, `missing=${summary.callsWithoutResult}`)
}

// ── R5：orphan result（call 在父会话）与未回调用 ────────────────────────
{
  const events = build([
    ['turn/start', { turn: 40 }],
    headerEvent(tools('read', 'pwsh')),
    callEvent('call_pending', 'pwsh', 40),
    resultEvent('call_from_parent', 40, 'inherited result'),
  ])
  const { rows, summary } = analyzeSession(events)
  const pending = rows[0].callsSample.find((entry) => entry.callId === 'call_pending')
  check('R5 找不到 call 的 result 计入 orphanResults', summary.orphanResults === 1, `orphan=${summary.orphanResults}`)
  check('R5b 发出未回的 call 计入 callsWithoutResult 且 resultSeq=null', summary.callsWithoutResult === 1 && pending.resultSeq === null, `missing=${summary.callsWithoutResult} resultSeq=${pending.resultSeq}`)
}

// ── R6：真实会话回归（存在才跑）─────────────────────────────────────────
{
  const pattern = 'C:/Users/*/.dsh/sessions/--*/session-*/session.v4.jsonl.zstd.jsonl'
  const found = globSync(pattern)
  if (found.length === 0) {
    console.log('SKIP  R6 未找到落盘会话（换机器跑时跳过真实样本回归）')
  } else {
    const events = readEvents(readFileSync(found[0], 'utf8'))
    const { rows, summary } = analyzeSession(events, { sampleRows: 3 })
    check('R6 真实 51 轮会话：13 条 header、turn 全部来自 turn/start', rows.length === 13 && summary.turnSource['turn/start'] === 13, `rows=${rows.length} src=${JSON.stringify(summary.turnSource)}`)
    check('R6b 真实会话：6 对折叠重写、0 orphan、0 未回', summary.resultDuplicates === 6 && summary.orphanResults === 0 && summary.callsWithoutResult === 0, `dup=${summary.resultDuplicates} orphan=${summary.orphanResults} missing=${summary.callsWithoutResult}`)
    check('R6c 真实会话：死 schema 占比落在 50%–60%（阶段一基线口径）', summary.lastHeader.deadRatio > 0.5 && summary.lastHeader.deadRatio < 0.6, `${(summary.lastHeader.deadRatio * 100).toFixed(2)}%`)
  }
}

console.log(`\n${passed}/${passed + failed} 通过`)
if (failed > 0) process.exitCode = 1
