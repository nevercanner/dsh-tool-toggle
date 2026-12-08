#!/usr/bin/env node
/**
 * 2×2 矩阵的**硬指标门槛**：把已发布的数字固化成可回归断言。
 *
 * 背景：数字写进了 CHANGELOG 和 Release notes，但没有任何 CI 守护——
 * 以后有人改 dropThreshold / chainTurns / planCleanup，死 schema 占比会漂，
 * 而 npm test 仍然全绿。本文件用两份真实会话做输入，断言：
 *   · 短会话（11 header / 163 工具）：0.5 / chain 1 下逐轮均非 core 死 schema ≤ 5%
 *   · 巨会话（85 header / 61 工具）：结构性到不了 5%（本轮新接入、还没被调用的
 *     工具是固有下限，见 README 口径 4），所以门槛是「不高于已发布值 + 余量」，
 *     并同时断言严格低于不清理基线。
 *
 * 输入路径可用环境变量覆盖（换机器 / 换会话时）：
 *   DSH_MATRIX_SHORT_SESSION=<短会话日志>  DSH_MATRIX_GIANT_SESSION=<巨会话日志>
 * 找不到就 SKIP（与 real-session-baseline.test.mjs 的 R6 同款策略）：
 * 真实样本回归是加分项，不是本机必过项。
 */
import { existsSync, readFileSync } from 'node:fs'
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

const SHORT_DEFAULT = 'C:/Users/HUAWEI/.dsh/sessions/--D-dsh-plugins--/session-b96620b1-0916-42fb-8704-ef45f02650f2/session.v4.jsonl.zstd'
const GIANT_DEFAULT = 'C:/Users/HUAWEI/.dsh/sessions/--D-openclaw-data-agents-shared-SOP-loop--/session-38b959e6-fd2f-440a-ab26-8bb53fe7b770/session.v4.jsonl.zstd'
const shortPath = process.env.DSH_MATRIX_SHORT_SESSION || SHORT_DEFAULT
const giantPath = process.env.DSH_MATRIX_GIANT_SESSION || GIANT_DEFAULT

/** 门槛值：短会话 ≤5%（README 关键结论：默认 0.3 到不了，0.5 才收敛）；
 *  巨会话的 5% 是结构性不可达（本轮新接入未调用的工具），
 *  已发布最好值 19.80%（0.5 / chain 1），门槛取 20%——再漂就红。 */
const SHORT_DEAD_CEILING = 0.05
const GIANT_DEAD_CEILING = 0.20
const CELL = { dropThreshold: 0.5, chainTurns: 1, lookbackTurns: 5 }

const load = (path) => collectSession(readLogText(path))

if (!existsSync(shortPath)) {
  console.log(`SKIP  短会话日志不存在：${shortPath}（设 DSH_MATRIX_SHORT_SESSION 可指定）`)
} else {
  const session = load(shortPath)
  const cell = runCell(session, CELL)
  const base = baselineOf(session)
  check('T1 短会话 0.5/chain1 逐轮均非 core 死 schema ≤ 5%', cell.meanDeadNonCoreRatio <= SHORT_DEAD_CEILING,
    `mean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% requests=${cell.requests}`)
  check('T2 短会话 清理后逐轮均严格低于不清理基线', cell.meanDeadNonCoreRatio < base.meanDeadNonCoreRatio,
    `clean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% baseline=${(base.meanDeadNonCoreRatio * 100).toFixed(2)}%`)
}

if (!existsSync(giantPath)) {
  console.log(`SKIP  巨会话日志不存在：${giantPath}（设 DSH_MATRIX_GIANT_SESSION 可指定）`)
} else {
  const session = load(giantPath)
  const cell = runCell(session, CELL)
  const base = baselineOf(session)
  check('T3 巨会话 0.5/chain1 逐轮均非 core 死 schema ≤ 20%（已发布 19.80%，5% 结构性不可达）', cell.meanDeadNonCoreRatio <= GIANT_DEAD_CEILING,
    `mean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% requests=${cell.requests}`)
  check('T4 巨会话 清理后逐轮均严格低于不清理基线', cell.meanDeadNonCoreRatio < base.meanDeadNonCoreRatio,
    `clean=${(cell.meanDeadNonCoreRatio * 100).toFixed(2)}% baseline=${(base.meanDeadNonCoreRatio * 100).toFixed(2)}%`)
}

if (failed > 0) {
  console.log(`${failed} 项失败`)
  process.exit(1)
}
console.log(`${passed}/${passed + failed} 通过`)
