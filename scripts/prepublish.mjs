#!/usr/bin/env node
/**
 * 发布前三条检查（任务 32）—— 缺一不发。
 * 1. fetch 远端：origin 可达、main 领先 origin 的提交已推（git fetch 后无领先提交）
 * 2. gh-proxy push 可达：gh release view 最新 tag 通（gh api 通即代理链路通）
 * 3. tag 绑 Release：最新 tag 必须存在且有 Release（gh release view 通）
 *
 * 用法：node scripts/prepublish.mjs [--skip-publish]
 * 退出码：0 = 三条全过；1 = 有缺失（打印缺哪条）。
 */
import { execSync } from 'node:child_process'

const result = { remote: false, ghProxy: false, release: false, errors: [] }

function tryRun(cmd, label) {
  try {
    execSync(cmd, { stdio: 'pipe', timeout: 60000 })
    return true
  } catch (error) {
    const out = String(error.stdout ?? '') + String(error.stderr ?? '')
    result.errors.push(label + ': ' + (out.split('\n').find((l) => l.trim()) ?? error.message))
    return false
  }
}

// 1. 远端可达 + 本地已推（git fetch 后与 origin/main 无差异）
result.remote = tryRun('git fetch origin main --quiet', 'fetch 远端') &&
  tryRun('git diff --quiet origin/main --', 'main 已推（无领先提交）')

// 2. gh-proxy 链路（gh api 通即代理放行了 api.github.com）
result.ghProxy = tryRun('gh api user --jq .login', 'gh api 可达')

// 3. 最新 tag 绑 Release
const tagOk = tryRun('git describe --tags --abbrev=0', '存在 tag')
if (tagOk) {
  const tag = execSync('git describe --tags --abbrev=0', { encoding: 'utf8' }).trim()
  try {
    execSync('gh release view ' + tag, { stdio: 'pipe', timeout: 60000 })
    result.release = true
  } catch (error) {
    result.errors.push('tag ' + tag + ' 未绑 Release: ' + String(error.stderr ?? error.message).split('\n')[0])
  }
}

console.log('发布前检查：')
console.log('  远端可达 + 已推   ', result.remote ? 'PASS' : 'FAIL')
console.log('  gh-proxy 链路     ', result.ghProxy ? 'PASS' : 'FAIL')
console.log('  最新 tag 绑 Release', result.release ? 'PASS' : 'FAIL')
if (result.errors.length > 0) {
  console.log('')
  for (const error of result.errors) console.log('  - ' + error)
  process.exitCode = 1
} else {
  console.log('\n三条全过，可以发布。')
}
