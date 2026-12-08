#!/usr/bin/env node
/**
 * `scripts/cleanup-matrix.mjs` 的契约测试。
 *
 * 这个脚本产出的数字要写进 CHANGELOG 和 Release notes，所以它自己必须先被钉住：
 *   · 同输入同输出（两轮重放逐字节相同）—— 否则「四列数字」不可复现；
 *   · chain 只增加保护（dropped(chain=1) ⊆ dropped(chain=0)）—— 否则 2×2 的 chain 列
 *     不是「chain 的作用」，而是别的东西在动；
 *   · 没有 tools 的部分 header 不计入样本（真实案例：session-0ce6e358 seq=199
 *     `reason=change` 只有 `{config}`，紧跟 model 切换）—— 否则「0 个工具」会被当成
 *     「0% 死 schema」，把分母做没了；
 *   · 死 schema 判定用「整段会话从未被调用」，所以 baseline 的末轮死比必须 > 清理后。
 */
import { collectSession, runCell, baselineOf, readLogText } from '../scripts/cleanup-matrix.mjs'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// ── 合成会话：3 个 header、一个从没被调用的死工具、一个本轮在用的工具 ──
const lines = []
const push = (event) => lines.push(JSON.stringify(event))
push({ type: 'turn/start', seq: 1, data: { turn: 1 } })
push({ type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'a', name: 'read' } })
push({ type: 'tool/result', seq: 3, data: { callId: 'a', message: { role: 'tool', content: 'ok' } } })
const tools = [
  { name: 'read', description: 'read a file from disk' },
  { name: 'dead_tool', description: 'never called at all' },
  { name: 'ghost_tool', description: 'also never called' },
]
push({ type: 'request/header', seq: 5, data: { reason: 'initial', header: { tools } } })
push({ type: 'request/header', seq: 6, data: { reason: 'change', header: { config: { provider: 'x' } } } })
push({ type: 'turn/start', seq: 7, data: { turn: 2 } })
push({ type: 'tool/call', seq: 8, data: { turn: 2, step: 1, callId: 'b', name: 'dead_tool' } })
push({ type: 'tool/result', seq: 9, data: { callId: 'b', message: { role: 'tool', content: 'ok' } } })
push({ type: 'request/header', seq: 10, data: { reason: 'change', header: { tools } } })

const session = collectSession(lines.join('\n'))
check('M1 无 tools 的部分 header 被跳过并计数', session.headers.length === 2 && session.skippedHeaders === 1 && session.totalHeaders === 3,
  `headers=${session.headers.length} skipped=${session.skippedHeaders}/${session.totalHeaders}`)
check('M2 header 归属 turn 用 turn/start 编号', session.headers[0].turn === 1 && session.headers[1].turn === 2,
  session.headers.map((h) => h.turn).join(','))

const cell = runCell(session, { dropThreshold: 0.3, chainTurns: 0, lookbackTurns: 5 })
const again = runCell(session, { dropThreshold: 0.3, chainTurns: 0, lookbackTurns: 5 })
check('M3 同输入同输出（两轮重放逐字节相同）', JSON.stringify(cell) === JSON.stringify(again))

const withChain = runCell(session, { dropThreshold: 0.3, chainTurns: 1, lookbackTurns: 5 })
const subset = withChain.perHeader.every((row) => row.dropped.every((name) => cell.perHeader.find((other) => other.seq === row.seq).dropped.includes(name)))
check('M4 chain 只增加保护：dropped(chain=1) ⊆ dropped(chain=0)', subset,
  `chain1=${JSON.stringify(withChain.perHeader.map((r) => r.dropped))} chain0=${JSON.stringify(cell.perHeader.map((r) => r.dropped))}`)

const base = baselineOf(session)
check('M5 baseline 未清理：末轮 3 个工具里只有「整段会话从未被调用」的 ghost_tool 是死的', base.tools === 3 && Math.abs(base.finalDeadRatio - 1 / 3) < 1e-9,
  `tools=${base.tools} dead=${(base.finalDeadRatio * 100).toFixed(1)}%`)
check('M6 清理后死 schema 严格低于 baseline', cell.finalDeadRatio < base.finalDeadRatio,
  `final=${(cell.finalDeadRatio * 100).toFixed(1)}% baseline=${(base.finalDeadRatio * 100).toFixed(1)}%`)

// ── 多帧 zstd：Node 的同步解码只吃第一帧，readLogText 必须逐帧拼 ──────────
{
  const { zstdCompressSync } = await import('node:zlib')
  const { writeFileSync, rmSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const path = fileURLToPath(new URL('./.tmp-matrix-multiframe.zstd', import.meta.url))
  const frame1 = zstdCompressSync(Buffer.from(lines[0] + '\n', 'utf8'))
  const frame2 = zstdCompressSync(Buffer.from(lines.slice(1).join('\n') + '\n', 'utf8'))
  writeFileSync(path, Buffer.concat([frame1, frame2]))
  const text = readLogText(path)
  const reread = collectSession(text)
  rmSync(path, { force: true })
  check('M7 多帧 zstd 逐帧解码后事件数完整', reread.headers.length === session.headers.length && text.split('\n').filter(Boolean).length === lines.length,
    `headers=${reread.headers.length} lines=${text.split('\n').filter(Boolean).length}/${lines.length}`)
}

const failed = results.filter((entry) => !entry.ok)
for (const entry of results) console.log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}${entry.extra ? ` — ${entry.extra}` : ''}`)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
