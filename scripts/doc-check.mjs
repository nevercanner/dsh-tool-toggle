#!/usr/bin/env node
/**
 * 口径漂移检测（48）：README 里的数字与代码常量一致性。
 *
 * 用法：node scripts/doc-check.mjs [--root .] [--json]
 *
 * 提取 src/index.ts cleanup 配置块的数字默认值 + tokenize/diagnostics 的口径常量，
 * 检查 README 是否提到每个键与其默认值。漂移即红（exit 1）——
 * 配置默认值改了 README 没跟上时，本脚本在 CI 里先红。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = process.argv[2] === '--json' ? process.argv[3] ?? '.' : process.argv[2] ?? '.'
const asJson = process.argv.includes('--json')

const read = (relative) => readFileSync(join(root, relative), 'utf8')

const indexSrc = read('src/index.ts')
const tokenizeSrc = read('src/tokenize.ts')
const diagnosticsSrc = read('src/diagnostics.ts')
const readme = read('README.md')

const drift = []

// 1) cleanup 配置块的数字默认值：键 → 默认值（花括号配平提取子块，不靠缩进正则）
const cleanupBlock = (() => {
  const start = indexSrc.indexOf('cleanup: z')
  if (start === -1) return ''
  const open = indexSrc.indexOf('{', start)
  if (open === -1) return ''
  let depth = 0
  for (let index = open; index < indexSrc.length; index += 1) {
    if (indexSrc[index] === '{') depth += 1
    else if (indexSrc[index] === '}') {
      depth -= 1
      if (depth === 0) return indexSrc.slice(start, index + 1)
    }
  }
  return ''
})()
const numericDefaults = new Map()
for (const match of cleanupBlock.matchAll(/(\w+): z\.number\(\)(?:\.min\([^)]*\))?(?:\.max\([^)]*\))?\.default\(([\d.]+)\)/g)) {
  numericDefaults.set(match[1], match[2])
}
for (const [key, value] of numericDefaults) {
  if (!readme.includes(key)) {
    drift.push(`README 未提到配置键 ${key}（默认 ${value}）`)
  } else if (!readme.includes(String(value))) {
    drift.push(`README 提到 ${key} 但没写默认值 ${value}`)
  }
}

// 2) 口径常量：估算器标识（README 用散文写「CJK 1.5 token/字」，代码里是常量串——两者都认）
const estimator = tokenizeSrc.match(/export const TOKEN_ESTIMATOR = '([^']+)'/)?.[1]
if (estimator && !readme.includes(estimator) && !/CJK 1\.5/.test(readme)) {
  drift.push(`README 未写估算器口径 ${estimator}（或散文形式「CJK 1.5」）`)
}
const baseline = diagnosticsSrc.match(/baselineTokens[^\n]*?(\d{4,})/)?.[1]
if (baseline && !readme.includes(baseline)) {
  drift.push(`README 未写基线 token ${baseline}`)
}


if (asJson) {
  console.log(JSON.stringify({ drift, checked: numericDefaults.size + 2 }, null, 2))
} else if (drift.length === 0) {
  console.log(`doc-check: README 与代码常量一致（${numericDefaults.size} 个配置默认值 + 2 个口径常量）`)
} else {
  console.error('doc-check: README 与代码常量漂移：')
  for (const item of drift) console.error(`  - ${item}`)
}

process.exit(drift.length === 0 ? 0 : 1)
