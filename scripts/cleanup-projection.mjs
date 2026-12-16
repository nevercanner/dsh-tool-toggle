#!/usr/bin/env node
/**
 * 真实会话复跑对比（阶段二交付的一部分）。
 *
 * 输入：阶段一在真实会话里落下的 diagnostics/real-session-tool-usage.jsonl
 * （一行一次请求：enabledTools[] 带每工具 estimatedDefinitionTokens、calledThisTurn、callCountTotal）。
 *
 * 输出：清理前 vs 清理后的工具定义 token、死 schema 占比，两行对照：
 *   默认（v0.3）      coreTools 4 个 + protectCore:false —— 没在用的 core 也清
 *   对照（旧默认）    coreTools 12 个 + protectCore:true —— core 全常开
 *
 * 说明与边界（别把估算当实测）：
 *  - 这里的「用过」= callCountTotal > 0，比清理逻辑更宽松：清理按 lookbackTurns 衰减，
 *    超出窗口的工具会被卸掉，所以真实清理后的集合 ≤ 本脚本算出的集合，节省只会更多。
 *  - token 仍是 chars/4 估算，与阶段一同口径，绝对值偏低，占比不受影响。
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

// v0.3 默认只暴露 4 个最高频工具，其余按需打开
const DEFAULT_CORE = ['read', 'edit', 'todo_write', 'skill']
// 对照用：旧默认（12 个 core + protectCore:true）
const LEGACY_CORE = [
  'read', 'write', 'edit', 'ops_read_files', 'ops_grep', 'ops_glob', 'ops_bash',
  'ops_inspect_local_file', 'todo_write', 'working_directory', 'skill', 'ask_user_question',
]

const path = resolve(process.argv[2] ?? 'diagnostics/real-session-tool-usage.jsonl')
if (!existsSync(path)) {
  console.error(`找不到真实会话 JSONL：${path}`)
  console.error('先打开埋点跑一段真实会话（config diagnostics.enabled=true 或 DSH_TOOL_TOGGLE_DIAG=1），或指定路径：')
  console.error('  node scripts/cleanup-projection.mjs <path-to-jsonl>')
  process.exit(2)
}

/** 每个工具在所有请求里的最大 token 估算 + 是否被调用过 */
const tools = new Map()
let requests = 0
let peakTokens = 0
let sumTokens = 0

const records = []
for (const line of readFileSync(path, 'utf8').split('\n')) {
  if (!line.trim()) continue
  let record
  try {
    record = JSON.parse(line)
  } catch {
    continue
  }
  records.push(record)
  requests += 1
  const enabled = Array.isArray(record.enabledTools) ? record.enabledTools : []
  const total = Number(record.toolDefinitionTokens ?? 0)
  peakTokens = Math.max(peakTokens, total)
  sumTokens += total
  for (const tool of enabled) {
    const name = String(tool?.name ?? '')
    if (!name) continue
    const tokens = Number(tool?.estimatedDefinitionTokens ?? 0)
    const entry = tools.get(name) ?? { name, tokens: 0, called: false }
    entry.tokens = Math.max(entry.tokens, tokens)
    if (Number(tool?.callCountTotal ?? 0) > 0 || record.calledThisTurn?.includes?.(name)) entry.called = true
    tools.set(name, entry)
  }
}

const all = [...tools.values()]
const sum = (list) => list.reduce((total, tool) => total + tool.tokens, 0)
const pct = (part, whole) => (whole === 0 ? '0.00' : ((part / whole) * 100).toFixed(2))

// 19. 前缀失效指标：相邻记录间 allow 签名（enabledTools 工具名排序 join）变化次数 / 总轮数
// —— 「稳定 > 裁剪」设计取舍的量化：频繁改工具集 = 前缀缓存抖动。
let prefixInvalidations = 0
let prefixPrev
let dataTurns = 0
for (const record of records) {
  const signature = Array.isArray(record?.enabledTools)
    ? record.enabledTools.map((entry) => entry?.name).filter(Boolean).sort().join("\0")
    : ""
  if (prefixPrev !== undefined && prefixPrev !== signature) prefixInvalidations += 1
  prefixPrev = signature
  dataTurns += 1
}

const beforeTokens = sum(all)
const deadBefore = all.filter((tool) => !tool.called)
const used = all.filter((tool) => tool.called)

const coreSet = new Set(DEFAULT_CORE)
const legacySet = new Set(LEGACY_CORE)
void coreSet
// 默认姿态：protectCore:false —— 没被调用的 core 也会被清，留下的只有用过的
const defaultRun = all.filter((tool) => tool.called)
// 对照：旧默认的 12 个 core 全常开
const legacyRun = all.filter((tool) => tool.called || legacySet.has(tool.name))

const report = (label, kept) => {
  const keptTokens = sum(kept)
  const dead = kept.filter((tool) => !tool.called)
  const deadTokens = sum(dead)
  return {
    label,
    tools: kept.length,
    tokens: keptTokens,
    dead: dead.length,
    deadTokens,
    deadPct: pct(deadTokens, keptTokens),
    savedPct: pct(beforeTokens - keptTokens, beforeTokens),
  }
}

const rows = [
  report('默认（core 4 + protectCore:false）', defaultRun),
  report('对照：旧默认（core 12 + protectCore:true）', legacyRun),
]

console.log(`\n真实会话复跑对比 · ${path}`)
console.log(`请求 ${requests} 次 · 清理前 ${all.length} 工具 / ${beforeTokens} token（峰值 ${peakTokens}，均值 ${Math.round(sumTokens / Math.max(1, requests))}）`)
console.log(`其中从没被调用 ${deadBefore.length} 个 / ${sum(deadBefore)} token = ${pct(sum(deadBefore), beforeTokens)}%\n`)
console.log('口径'.padEnd(34) + '工具'.padStart(6) + 'token'.padStart(9) + '死工具'.padStart(8) + '死token%'.padStart(11) + '省%'.padStart(8))
for (const row of rows) {
  console.log(
    row.label.padEnd(34)
    + String(row.tools).padStart(6)
    + String(row.tokens).padStart(9)
    + String(row.dead).padStart(8)
    + String(row.deadPct).padStart(11)
    + String(row.savedPct).padStart(8),
  )
}
console.log('前缀失效比：' + prefixInvalidations + '/' + dataTurns + ' = ' + (dataTurns === 0 ? '0.00' : ((prefixInvalidations / dataTurns) * 100).toFixed(2)) + '%（allow 签名变化次数 / 记录数 —— 频繁改工具集 = 前缀缓存抖动）')
console.log('\n口径说明：chars/4 估算，中文偏低；「用过」= callCountTotal>0，比真实清理（lookback 衰减）更宽松，')
console.log('所以真实清理后的集合 ≤ 上表，节省只会更多。死 schema 硬指标看「死token%」列，阈值 5%。')