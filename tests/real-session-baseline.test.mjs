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
 *  - R7 真实样本的 callsSample 与 turn/start 同源；resultSeq = 首次到达、rewriteSeq = 重写
 *  - R8 多帧 zstd（session.v4.jsonl.zstd）：按 magic 切帧逐帧解压，合成完整事件流
 *  - R9 末行死 schema 分母用末行自己的 selfToolsExcluded，不用全量合计（负分母回归）
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { globSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { analyzeSession, readEvents, readEventsFromFile } from '../scripts/real-session-baseline.mjs'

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
    // R7：`callsSample.turn` 与 `turn/start` 是同一套编号（expiry 单测直接拿它构造 `payload.turn`）
    // 口径已经写进 `src/history.ts` 的文件注释：fork 会话不重编号，插件自己的轮计数器不参与判定。
    const full = analyzeSession(events, { sampleRows: 256 })
    const samples = full.rows.flatMap((row) => row.callsSample ?? [])
    const turnStarts = new Set(
      events.filter((event) => event.type === 'turn/start').map((event) => Number(event.data.turn)),
    )
    check('R7 真实会话：callsSample.turn 全部来自 turn/start 编号（同源，不重编号）',
      samples.length > 0 && samples.every((sample) => turnStarts.has(Number(sample.turn))),
      `samples=${samples.length} turns=${samples.slice(0, 3).map((sample) => sample.turn).join(',')}`)

    // R7b：折叠重写的两个 seq 各自有口——resultSeq 必须是该 callId 的**首次** result seq，
    // rewriteSeq 是重写那条的 seq。反过来说：拿 rewriteSeq 当「结果到达时刻」会让
    // `pendingExpiry` 把「结果早到了、只是被裁剪」误判成「结果延迟到达」，移队偏晚。
    const firstResultSeq = new Map()
    for (const event of events) {
      if (event.type !== 'tool/result') continue
      const callId = String(event.data?.message?.toolCallId ?? event.data?.callId ?? '')
      if (!callId) continue
      const seq = Number(event.seq)
      const known = firstResultSeq.get(callId)
      if (known === undefined || seq < known) firstResultSeq.set(callId, seq)
    }
    // 同一个 call 会出现在多行 callsSample 里（每行样例是「turn ≤ 本行」的累积），
    // 所以比数量前必须按 callId 去重：13 行会把 6 对重写放大成几十条。
    const distinct = new Map()
    for (const sample of samples) if (sample.callId) distinct.set(sample.callId, sample)
    const rewritten = [...distinct.values()].filter((sample) => sample.rewriteSeq != null)
    check('R7b 重写样本：resultSeq = 首次到达 seq、rewriteSeq = 重写 seq，且两者同属一个 callId',
      rewritten.length === summary.resultDuplicates
        && rewritten.every((sample) => sample.resultSeq < sample.rewriteSeq
          && sample.resultSeq === firstResultSeq.get(sample.callId)),
      `rewrites=${rewritten.length} dup=${summary.resultDuplicates} `
        + `sample=${rewritten.slice(0, 2).map((sample) => `${sample.resultSeq}→${sample.rewriteSeq}`).join(' ')}`)
  }
}

// ── R8：多帧 zstd 落盘（session.v4.jsonl.zstd）的读入路径 ─────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'rst-'))
  const file = join(dir, 'session.v4.jsonl.zstd')
  // 两帧：帧边界落在任意字节位置（第二帧从奇数偏移开始），合成后必须仍是完整 JSONL
  const frameA = zstdCompressSync(Buffer.from(JSON.stringify({ seq: 0, type: 'turn/start', data: { turn: 1 } }) + '\n', 'utf8'))
  const frameB = zstdCompressSync(Buffer.from(JSON.stringify({ seq: 1, type: 'request/header', data: { header: { tools: tools('read', 'pwsh') } } }) + '\n', 'utf8'))
  writeFileSync(file, Buffer.concat([frameA, frameB]))
  const text = readEventsFromFile(file)
  const events = readEvents(text)
  check('R8 .jsonl.zstd 按 magic 切帧逐帧解压，两帧合成完整事件流', events.length === 2 && events[1].type === 'request/header', `events=${events.length}`)
  check('R8b 解压后可直接 analyzeSession 出基线行', (() => {
    const { rows } = analyzeSession(events)
    return rows.length === 1 && rows[0].tools === 2
  })(), `rows=${(() => { const { rows } = analyzeSession(events); return rows.length })()}`)
  rmSync(dir, { recursive: true, force: true })
}

// ── R9：末行死 schema 分母 = 末行 tools − 末行 selfToolsExcluded ──────
{
  const events = build([
    ['turn/start', { turn: 1 }],
    headerEvent(tools('tool_permission', 'tool_toggle', 'read', 'pwsh')), // 首行 selfExcl=2
    ['turn/start', { turn: 2 }],
    headerEvent(tools('compress', 'read', 'pwsh')),                      // 末行 selfExcl=1（上下文工具）
  ])
  const { summary, rows } = analyzeSession(events)
  const last = rows.at(-1)
  check('R9 末行分母用末行自己的 selfToolsExcluded，不是全量合计',
    summary.lastHeader.selfExcluded === last.selfToolsExcluded
    && summary.lastHeader.tools - summary.lastHeader.selfExcluded === 2,
    `tools=${summary.lastHeader.tools} selfExcluded=${summary.lastHeader.selfExcluded} (全量合计=${summary.selfToolsExcluded} 会算出 ${summary.lastHeader.tools - summary.selfToolsExcluded})`)
}

console.log(`\n${passed}/${passed + failed} 通过`)
if (failed > 0) process.exitCode = 1
