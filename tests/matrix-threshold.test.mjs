#!/usr/bin/env node
/**
 * 2×2 矩阵的**硬指标门槛**：把已发布的数字固化成可回归断言。
 *
 * 背景：数字写进了 CHANGELOG 和 Release notes，但没有任何 CI 守护——
 * 以后有人改 dropThreshold / chainTurns / planCleanup，死 schema 逐轮均会漂，
 * 而 npm test 仍然全绿。
 *
 * 两级输入（env 覆盖优先）：
 *   · 完整会话（DSH_MATRIX_SHORT_SESSION / DSH_MATRIX_GIANT_SESSION 指向落盘日志）：
 *     T1–T4 硬门槛 —— 短会话逐轮均非 core 死 schema ≤5%（任务书硬指标）、
 *     巨会话 ≤20%（巨会话 5% 结构性不可达，见 README 口径 4）、两份都严格低于基线。
 *   · 仓库自带最小样本（tests/fixtures/matrix-*-sample.jsonl，各前 3 条 header）：
 *     S1–S3 —— 只断言「清理有效（严格低于基线）」+ 巨样本 ≤20%。
 *     **≤5% 是全量会话属性**：短会话前 3 条 header 的逐轮均就是 9.52%（早期
 *     header 里「还没轮到被调用」的工具占分母），拿样本断言 ≤5% 是把门槛
 *     定在样本撑不起的位置，所以样本模式不背这个数。样本保证的是「门槛测试
 *     在 CI 里真的执行了清理逻辑」，不是「门槛数字成立」。
 *
 * 两层都找不到（env 没指、样本也不在）才 SKIP —— 正常 checkout 不会走到这。
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { collectSession, readLogText, runCell, baselineOf } from '../scripts/cleanup-matrix.mjs'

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

const here = fileURLToPath(new URL('.', import.meta.url))
const SHORT_DEFAULT = 'C:/Users/HUAWEI/.dsh/sessions/--D-dsh-plugins--/session-b96620b1-0916-42fb-8704-ef45f02650f2/session.v4.jsonl.zstd'
const GIANT_DEFAULT = 'C:/Users/HUAWEI/.dsh/sessions/--D-openclaw-data-agents-shared-SOP-loop--/session-38b959e6-fd2f-440a-ab26-8bb53fe7b770/session.v4.jsonl.zstd'
const CELL = { dropThreshold: 0.5, chainTurns: 1, lookbackTurns: 5 }

/** env 路径优先；找不到退回仓库自带最小样本；都没有返回 null（调用方 SKIP） */
const resolveInput = (envName, defaultPath, fixture) => {
  const candidate = process.env[envName] || defaultPath
  if (existsSync(candidate)) return { path: candidate, mode: 'full' }
  if (existsSync(fixture)) return { path: fixture, mode: 'sample' }
  return null
}

const shortInput = resolveInput('DSH_MATRIX_SHORT_SESSION', SHORT_DEFAULT, `${here}fixtures/matrix-short-sample.jsonl`)
const giantInput = resolveInput('DSH_MATRIX_GIANT_SESSION', GIANT_DEFAULT, `${here}fixtures/matrix-giant-sample.jsonl`)

if (!shortInput) {
  console.log(`SKIP  短会话输入不存在（env 与 fixtures 都找不到）`)
} else {
  const session = collectSession(readLogText(shortInput.path))
  const cell = runCell(session, CELL)
  const base = baselineOf(session)
  if (shortInput.mode === 'full') {
    check('T1 短会话 0.5/chain1 逐轮均非 core 死 schema ≤ 5%', cell.meanDeadNonCoreRatio <= 0.05,
      `mean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% requests=${cell.requests}`)
  } else {
    console.log(`NOTE  短会话走最小样本（前 ${cell.requests} 条 header），≤5% 是全量属性，样本只断言清理有效`)
  }
  check(shortInput.mode === 'full' ? 'T2 短会话 清理后逐轮均严格低于不清理基线' : 'S1 短样本 清理后逐轮均严格低于不清理基线',
    cell.meanDeadNonCoreRatio < base.meanDeadNonCoreRatio,
    `clean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% baseline=${(base.meanDeadNonCoreRatio * 100).toFixed(2)}%`)
}

if (!giantInput) {
  console.log(`SKIP  巨会话输入不存在（env 与 fixtures 都找不到）`)
} else {
  const session = collectSession(readLogText(giantInput.path))
  const cell = runCell(session, CELL)
  const base = baselineOf(session)
  if (giantInput.mode === 'full') {
    check('T3 巨会话 0.5/chain1 逐轮均非 core 死 schema ≤ 20%', cell.meanDeadNonCoreRatio <= 0.20,
      `mean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% requests=${cell.requests}`)
  } else {
    check('S2 巨样本 逐轮均非 core 死 schema ≤ 20%', cell.meanDeadNonCoreRatio <= 0.20,
      `mean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% requests=${cell.requests}`)
  }
  check(giantInput.mode === 'full' ? 'T4 巨会话 清理后逐轮均严格低于不清理基线' : 'S3 巨样本 清理后逐轮均严格低于不清理基线',
    cell.meanDeadNonCoreRatio < base.meanDeadNonCoreRatio,
    `clean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% baseline=${(base.meanDeadNonCoreRatio * 100).toFixed(2)}%`)
}

if (failed > 0) {
  console.log(`${failed} 项失败`)
  process.exit(1)
}
console.log(`${passed}/${passed + failed} 通过（短=${shortInput ? shortInput.mode : 'SKIP'} 巨=${giantInput ? giantInput.mode : 'SKIP'}）`)
