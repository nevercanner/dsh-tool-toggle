#!/usr/bin/env node
/**
 * 汇总命令：读 diagnostics/tool-usage.jsonl，回答一个问题 ——
 * 「开启但从未被调用的死 schema 占工具定义 token 的多少？离 5% 阈值还差多远？」
 *
 * 用法：
 *   node scripts/tool-report.mjs [--path diagnostics/tool-usage.jsonl] [--top 20] [--threshold 5] [--strict] [--json]
 *
 * 口径（与 src/tokenize.ts 的 estimateTokens 一致，记录里带 estimator 字段）：
 *   - 每个工具的定义 token 取该工具在所有记录里的**最大值**（定义不会缩水，取 max 不会低估）
 *   - 每个工具的调用次数取 callCounts 里的**最大值**（累计值单调增）
 *   - 死 schema = 进过请求（enabledTools 里出现过）且累计调用次数为 0
 *   - 占比按会话加权：Σ死亡工具token / Σ全部工具token（单会话 fixture 上等价于直接相除）
 */
import { readFileSync, existsSync } from 'node:fs'
import { OWN_LAYER_PREFIXES } from '../lib/dashboard.js'
import { attributeInvalidations } from '../lib/compaction-reconcile.js'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const next = args[index + 1]
  return next !== undefined && !next.startsWith('--') ? next : true
}

const path = String(flag('path', 'diagnostics/tool-usage.jsonl'))
const top = Number(flag('top', 20))
const threshold = Number(flag('threshold', 5))
const strict = args.includes('--strict')
const asJson = args.includes('--json')

if (!existsSync(path)) {
  console.error(`找不到 JSONL：${path}`)
  console.error('先跑一次带埋点的会话（config: diagnostics.enabled=true 或 env DSH_TOOL_TOGGLE_DIAG=1），')
  console.error('或者用 fixture 造一份：npm run tools:fixture')
  process.exit(2)
}

const raw = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '')
const records = []
const badLines = []
for (const [index, line] of raw.entries()) {
  try {
    records.push(JSON.parse(line))
  } catch {
    badLines.push(index + 1)
  }
}

if (records.length === 0) {
  console.error(`JSONL 里没有可用记录：${path}`)
  process.exit(2)
}

const estimators = new Set(records.map((record) => record.estimator).filter(Boolean))
if (estimators.size > 1) {
  console.error(`估算器口径不一致，拒绝混算：${[...estimators].join(' / ')}`)
  process.exit(2)
}
const estimator = [...estimators][0] ?? '(未标注)'

// 前缀失效口径：allow 签名（allow.join('\0')）相邻记录间的变化次数。
// JSONL 不落 allow 本身，用「本轮进入请求的工具名排序后 join」作签名代理
// （recordStep 的 enabledTools 来自 restrict 过滤后的 schemas，与 allow 同源）。
// 只在汇总层计算，不改 JSONL 每行结构。
let prefixInvalidations = 0
// 决策归因：cleanup 每轮决定的 reason 分布（kept/dropped 合计口径）
const reasonCounts = new Map()
const prefixSignaturePrev = new Map()
// 按会话聚合：每个会话的最后一个快照决定「当前开启了什么」
const sessions = new Map()
for (const record of records) {
  const id = record.sessionId ?? '(unknown)'
  let session = sessions.get(id)
  if (!session) {
    session = { id, tokens: new Map(), calls: new Map(), last: record, turns: 0, records: 0, prefixInvalidations: 0 }
    sessions.set(id, session)
  }
  session.records += 1
  const signature = Array.isArray(record.enabledTools)
    ? record.enabledTools.map((entry) => entry.name).sort().join('\0')
    : ''
  if (prefixSignaturePrev.has(id) && prefixSignaturePrev.get(id) !== signature) {
    prefixInvalidations += 1
    session.prefixInvalidations += 1
  }
  for (const group of [record.decision?.kept, record.decision?.dropped]) {
    if (!Array.isArray(group)) continue
    for (const item of group) {
      if (item && typeof item.reason === 'string' && item.reason !== '') reasonCounts.set(item.reason, (reasonCounts.get(item.reason) ?? 0) + 1)
    }
  }
  prefixSignaturePrev.set(id, signature)
  session.turns = Math.max(session.turns, Number(record.turn) || 0)
  session.last = record
  for (const entry of record.enabledTools ?? []) {
    const previous = session.tokens.get(entry.name) ?? 0
    session.tokens.set(entry.name, Math.max(previous, Number(entry.estimatedDefinitionTokens) || 0))
  }
  for (const [name, count] of Object.entries(record.callCounts ?? {})) {
    session.calls.set(name, Math.max(session.calls.get(name) ?? 0, Number(count) || 0))
  }
}

// 全局工具表
const tools = new Map()
let totalTokens = 0
let deadTokens = 0
const dead = []
const sessionShares = []

for (const session of sessions.values()) {
  let sessionTokens = 0
  let sessionDeadTokens = 0
  for (const [name, tokens] of session.tokens) {
    const calls = session.calls.get(name) ?? 0
    let tool = tools.get(name)
    if (!tool) {
      tool = { name, tokens, calls, sessions: 0 }
      tools.set(name, tool)
    }
    tool.tokens = Math.max(tool.tokens, tokens)
    tool.calls = Math.max(tool.calls, calls)
    tool.sessions += 1
    sessionTokens += tokens
    if (calls === 0) {
      sessionDeadTokens += tokens
      if (!dead.includes(name)) dead.push(name)
    }
  }
  totalTokens += sessionTokens
  deadTokens += sessionDeadTokens
  sessionShares.push({
    sessionId: session.id,
    turns: session.turns,
    records: session.records,
    tools: session.tokens.size,
    tokens: sessionTokens,
    deadTokens: sessionDeadTokens,
  })
}

const share = totalTokens === 0 ? 0 : (deadTokens / totalTokens) * 100
const sorted = [...tools.values()].sort((left, right) => right.tokens - left.tokens)

// 43：与压缩器对账 —— 前缀失效拆三类：本插件施加 / 压缩器同轮 / 无法归因（旧记录）
const attribution = { compaction: 0, plugin: 0, unattributed: 0 }
{
  const bySession = new Map()
  for (const record of records) {
    const id = record.sessionId ?? '(unknown)'
    if (!bySession.has(id)) bySession.set(id, { sigs: [], flags: [] })
    const bucket = bySession.get(id)
    bucket.sigs.push(Array.isArray(record.enabledTools) ? record.enabledTools.map((entry) => entry.name).sort().join('\0') : '')
    bucket.flags.push(record.compactionThisTurn === true)
  }
  for (const bucket of bySession.values()) {
    const split = attributeInvalidations(bucket.sigs, bucket.flags)
    attribution.compaction += split.compaction
    attribution.plugin += split.plugin
    attribution.unattributed += split.unattributed
  }
}
// 35：own-layer 用量（ops 层建议信号）—— own-layer 前缀工具的调用次数（0 次 = 建议撤）
const maxCalls = new Map()
for (const record of records) {
  for (const [name, count] of Object.entries(record.callCounts ?? {})) {
    if (count > (maxCalls.get(name) ?? 0)) maxCalls.set(name, count)
  }
}
const ownLayerUsage = (() => {
  const names = new Set()
  for (const record of records) {
    for (const tool of record.enabledTools ?? []) {
      if (OWN_LAYER_PREFIXES.some((prefix) => tool.name.startsWith(prefix))) names.add(tool.name)
    }
  }
  const list = [...names].map((name) => ({ name, calls: maxCalls.get(name) ?? 0 })).sort((a, b) => (a.name < b.name ? -1 : 1))
  return { total: list.length, zeroCall: list.filter((tool) => tool.calls === 0).length, tools: list }
})()

if (asJson) {
  console.log(
    JSON.stringify(
      {
        path,
        estimator,
        records: records.length,
        badLines: badLines.length,
        sessions: sessionShares,
        totalTokens,
        deadTokens,
        deadSharePct: Number(share.toFixed(2)),
        threshold,
        pass: share <= threshold,
        /** allow 签名变化次数 / 记录数（前缀缓存抖动比；参考列，不作为门槛） */
        prefixInvalidations,
        prefixInvalidationRatio: records.length === 0 ? 0 : Number((prefixInvalidations / records.length).toFixed(4)),
        /** 43：前缀失效归因拆分（本插件 / 压缩器 / 无法归因） */
        attribution,
        /** 35：own-layer 用量（ops 层建议信号） */
        ownLayerUsage,
        /** cleanup 决定归因：reason → 出现次数（kept+dropped 合计口径） */
        reasons: Object.fromEntries(reasonCounts),
        dead: dead.map((name) => ({ name, tokens: tools.get(name)?.tokens ?? 0 })),
        tools: sorted,
      },
      null,
      2,
    ),
  )
  process.exit(strict && share > threshold ? 1 : 0)
}

const pad = (value, width) => String(value).padEnd(width)
const num = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

console.log(`\n报告来源：${path}`)
console.log(
  `记录 ${records.length} 行 · 会话 ${sessions.size} 个 · 估算器 ${estimator}` +
    (badLines.length > 0 ? ` · 坏行 ${badLines.length}` : ''),
)
console.log('\n口径说明：CJK 1.5 token/字 + 其余 0.25 token/字（v0.6.0 起），绝对值仍偏低；占比指标不受影响。')
console.log('\n会话快照：')
console.log(`  ${pad('sessionId', 26)}${pad('轮次', 6)}${pad('工具数', 8)}${pad('定义token', 12)}${pad('死schema token', 16)}占比`)
for (const session of sessionShares) {
  const pct = session.tokens === 0 ? 0 : (session.deadTokens / session.tokens) * 100
  console.log(
    `  ${pad(session.sessionId, 26)}${pad(session.turns, 6)}${pad(session.tools, 8)}${pad(
      num(session.tokens),
      12,
    )}${pad(num(session.deadTokens), 16)}${pct.toFixed(1)}%`,
  )
}

console.log(`\n按 token 排序 Top ${Math.min(top, sorted.length)}：`)
console.log(`  ${pad('#', 4)}${pad('工具', 34)}${pad('定义token', 12)}${pad('累计调用', 10)}状态`)
sorted.slice(0, top).forEach((tool, index) => {
  const state = tool.calls === 0 ? 'DEAD（从未调用）' : `${tool.calls} 次`
  console.log(
    `  ${pad(index + 1, 4)}${pad(tool.name, 34)}${pad(num(tool.tokens), 12)}${pad(
      tool.calls,
      10,
    )}${state}`,
  )
})

if (reasonCounts.size > 0) {
  const reasonTotal = [...reasonCounts.values()].reduce((sum, count) => sum + count, 0)
  console.log('\n清理决定归因（reason 占比）：')
  for (const [reason, count] of [...reasonCounts.entries()].sort((left, right) => right[1] - left[1])) {
    console.log(`  ${pad(reason, 14)}${(count / reasonTotal * 100).toFixed(1)}%`)
  }
}
console.log('\n死 schema 明细（开启但从未被调用）：')
if (dead.length === 0) {
  console.log('  无')
} else {
  const deadList = dead
    .map((name) => ({ name, tokens: tools.get(name)?.tokens ?? 0 }))
    .sort((left, right) => right.tokens - left.tokens)
  for (const item of deadList) {
    console.log(`  - ${pad(item.name, 34)}${num(item.tokens)} token`)
  }
}

const verdict = share <= threshold ? 'PASS' : `FAIL（超出 ${(share - threshold).toFixed(1)} 个百分点）`
console.log('\n验收口径（硬指标）：')
console.log(`  死 schema 占比        ${share.toFixed(2)}%`)
console.log(`  阈值                   ${threshold}%`)
console.log(`  判定                   ${verdict}`)
console.log('参考列（不作为门槛）：')
console.log(`  工具定义 token 合计    ${num(totalTokens)}（基线约 11,000）`)
console.log(`  前缀失效比            ${prefixInvalidations}/${records.length} = ${((records.length === 0 ? 0 : prefixInvalidations / records.length) * 100).toFixed(2)}%（allow 签名变化次数 / 记录数）`)
console.log(`  前缀失效归因          本插件 ${attribution.plugin} / 压缩器 ${attribution.compaction} / 无法归因 ${attribution.unattributed}（43 对账）`)
if (ownLayerUsage.total > 0) {
  console.log(`  own-layer 用量       ${ownLayerUsage.total} 个工具，${ownLayerUsage.zeroCall} 个整会话零调用（ops 层建议撤；35）`)
  for (const tool of ownLayerUsage.tools.filter((item) => item.calls === 0)) {
    console.log(`    - ${pad(tool.name, 34)}0 次调用`)
  }
}
console.log(`  死 schema token 合计   ${num(deadTokens)}（${dead.length} 个工具）`)
if (sessionShares.length > 0) {
  console.log('  单会话快照：')
  for (const session of sessionShares) {
    console.log(`    ${session.sessionId}: ${num(session.tokens)} token / ${session.tools} 个工具`)
  }
}

process.exit(strict && share > threshold ? 1 : 0)
