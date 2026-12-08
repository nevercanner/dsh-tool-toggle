/**
 * tsc 解析器：本机没有 DSH source checkout 时，仍让 `npm run check` / 构建可用。
 *
 * 查找顺序（命中即用）：
 *  1. $DSH_CHECKOUT/node_modules/.bin/tsc（标准 checkout 布局）
 *  2. ./node_modules/typescript/bin/tsc（本地 devDependency 虽未声明，但装了就用）
 *  3. ~/.dsh/npm-cache/_npx/<hash>/node_modules/typescript/bin/tsc（npx 缓存里已有的副本）
 *  4. PATH 上的 tsc
 *
 * 用法：node scripts/tsc.mjs -p tsconfig.json [--noEmit]
 */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

function firstExisting(candidates) {
  for (const file of candidates) {
    if (file && existsSync(file)) return file
  }
  return undefined
}

function npxCopies() {
  const base = process.env.DSH_NPX_CACHE || join(homedir(), '.dsh', 'npm-cache', '_npx')
  if (!existsSync(base)) return []
  const found = []
  for (const entry of readdirSync(base)) {
    const file = join(base, entry, 'node_modules', 'typescript', 'bin', 'tsc')
    if (existsSync(file)) found.push(file)
  }
  return found
}

const checkout = process.env.DSH_CHECKOUT || join(homedir(), '.dsh', 'dsh-harness')
const local = join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc')

const tsc = firstExisting([join(checkout, 'node_modules', '.bin', 'tsc'), local, ...npxCopies()])

if (!tsc) {
  console.error(
    'tsc not found. Set DSH_CHECKOUT to a dsh source checkout, or install typescript locally.',
  )
  process.exit(2)
}

// 1) 真二进制（含 .cmd 包装）：直接执行
// 2) 纯 .js 入口：交给 node 执行（Windows 上 .js 没有执行位）
const args = process.argv.slice(2)
const isScript = /\.(c?js|mjs)$/.test(tsc) || !existsSync(`${tsc}.cmd`)
const result = isScript
  ? spawnSync(process.execPath, [resolve(tsc), ...args], { stdio: 'inherit' })
  : spawnSync(tsc, args, { stdio: 'inherit', shell: false })

if (result.error) {
  console.error(`tsc failed to start: ${result.error.message}`)
  process.exit(2)
}
process.exit(result.status ?? 1)
