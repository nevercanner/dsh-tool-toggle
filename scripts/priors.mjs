#!/usr/bin/env node
/**
 * 跨会话来源先验的离线聚合（任务 21）—— 供 cleanup.sourcePrior 运行时只读。
 *
 * 扫历史诊断 JSONL（一个或多个文件/目录），按工具名来源前缀（mcp__<server>__）聚合
 * 调用率，写 priors.json：
 *   { "version": 1, "priors": { "mcp__rea__": 0.02, ... } }
 * 调用率口径：该来源下所有工具的累计调用次数 / 该来源下所有工具的累计出现次数
 * （出现 = 在 enabledTools 里出现过一次；从未出现过的来源不计入分母，避免小分母虚高）。
 *
 * 用法：
 *   node scripts/priors.mjs --out ~/.dsh/tool-toggle/priors.json <jsonl...>
 *   node scripts/priors.mjs --out priors.json diagnostics/            # 目录递归
 *
 * 纯函数核心 aggregatePriors(records) 可单测（tests/priors.test.mjs）。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_PREFIX = /^((?:[a-z][a-z0-9_]*)__[a-z0-9_-]*__)/

/** 从工具名提取来源前缀；无来源层 → undefined */
export function sourcePrefixOf(name) {
  if (typeof name !== 'string' || name === '') return undefined
  const match = SOURCE_PREFIX.exec(name)
  return match ? match[1] : undefined
}

/**
 * 聚合一层 JSONL 记录 → { prefix: rate }。
 * rate = 来源调用次数 / 来源出现次数；出现 0 次的来源不进结果（分母不可信）。
 */
export function aggregatePriors(records) {
  const calls = new Map()
  const appears = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') continue
    const counts = record.callCounts
    const enabled = Array.isArray(record.enabledTools) ? record.enabledTools : []
    const enabledNames = new Set(enabled.map((entry) => (entry && entry.name) || ''))
    if (counts && typeof counts === 'object') {
      for (const [name, count] of Object.entries(counts)) {
        const prefix = sourcePrefixOf(String(name))
        if (!prefix) continue
        // callCounts 是会话累计口径：跨记录取 max，不求和（求和会重复计数）
        calls.set(prefix, Math.max(calls.get(prefix) ?? 0, Math.max(0, Number(count) || 0)))
      }
    }
    for (const name of enabledNames) {
      const prefix = sourcePrefixOf(String(name))
      if (prefix) appears.set(prefix, (appears.get(prefix) ?? 0) + 1)
    }
  }
  const out = {}
  for (const [prefix, appearCount] of appears) {
    const callCount = calls.get(prefix) ?? 0
    if (appearCount === 0) continue
    out[prefix] = Math.round((callCount / appearCount) * 10000) / 10000
  }
  return out
}

/** 读 JSONL（文件或目录递归）；失败返回 [] */
export function readJsonlFiles(targets) {
  const files = []
  const expand = (path) => {
    try {
      if (existsSync(path) && statSync(path).isDirectory()) {
        for (const entry of readdirSync(path)) expand(join(path, entry))
      } else if (path.endsWith('.jsonl') && existsSync(path)) files.push(path)
    } catch { /* 跳过不可读 */ }
  }
  for (const target of targets ?? []) expand(resolve(target))
  const records = []
  for (const file of files) {
    try {
      const text = readFileSync(file, 'utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try { records.push(JSON.parse(trimmed)) } catch { /* 坏行跳过 */ }
      }
    } catch { /* 文件读失败跳过 */ }
  }
  return records
}

function parseArgs(argv) {
  const args = { out: 'priors.json', targets: [] }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') { args.out = argv[++i] }
    else args.targets.push(argv[i])
  }
  return args
}

function main(argv) {
  const args = parseArgs(argv)
  if (args.targets.length === 0) {
    console.error('用法: node scripts/priors.mjs --out <priors.json> <jsonl 文件或目录>...')
    return 1
  }
  const records = readJsonlFiles(args.targets)
  const priors = aggregatePriors(records)
  const outPath = resolve(args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), priors }, null, 2) + '\n', 'utf8')
  const entries = Object.entries(priors)
  console.log(`聚合完成：${records.length} 条记录 → ${entries.length} 个来源前缀 → ${outPath}`)
  for (const [prefix, rate] of entries.sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log(`  ${prefix}: ${rate}`)
  }
  return 0
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).endsWith('scripts/priors.mjs')
if (invokedDirectly) process.exitCode = main(process.argv.slice(2))
