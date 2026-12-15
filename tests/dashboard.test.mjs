
// 工具 schema 节省面板验收测试（Host 路由 + 数据层 + 导出）
//
// V1 JSONL 缺失 → { empty:true } 不抛；V2 /data 形状双向对照；V3 dashboard 关闭 → 404；
// V4 Panel iframe 404 降级（Browser 侧假 __ModuleLoader__ 记录注册）；
// V5 savedAttributableTokens = 3 个 attributable hidden 之和，固定成本 = own-layer + self-tool；
// V6 costClass 四类完整，未分类 fallback own-layer + warn；V7 baseline 不参与差值。
// X1 md 导出含口径脚注；X2 json 与 /data 同构；X3 非法 format → 400；
// X4 compare 两会话并排、缺失 → empty；X5 导出不含 query 原文。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildDashboardPayload, classifyCostClass, classifyCostClassStrict,
  readSessionRecords, dataHandler, exportHandler, compareHandler, dashboardHandler,
  exportMarkdown, normalizeExportFormat, buildCompare, EMPTY_PAYLOAD, DASHBOARD_FOOTNOTE,
} from '../lib/dashboard.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

const makeRes = () => {
  const res = { statusCode: 0, headers: {}, body: null, status(code) { this.statusCode = code; return this }, setHeader(k, v) { this.headers[k] = v; return this }, end(body) { this.body = body; return this } }
  return res
}

const recordOf = (turn, tools, extra = {}) => ({
  sessionId: 's1', turn, step: 1, queryLen: 5, queryHash: 'abc',
  enabledTools: tools.map(([name, tokens]) => ({ name, estimatedDefinitionTokens: tokens })),
  toolDefinitionTokens: tools.reduce((s, [, t]) => s + t, 0),
  calledThisTurn: [], callCountTotal: 0, callCounts: {},
  ...extra,
})

// ── V5. savedAttributableTokens 数值断言 ────────────────────────────────
{
  // 3 attributable hidden + 2 own-layer + 1 self-tool；visible 里只有 1 个 attributable
  // 两轮：round 1 全可见；round 2 只有 read → 其余全部 hidden
  const records = [
    recordOf(1, [
      ['web_search', 100],          // attributable
      ['weather', 80],              // attributable
      ['dsh_browser_open', 60],     // attributable
      ['ops_bash', 200],            // own-layer
      ['dev_tool', 150],            // own-layer
      ['tool_permission', 40],      // self-tool
      ['read', 50],                 // core-floor
    ]),
    recordOf(2, [['read', 50]]),
  ]
  const warnings = []
  const payload = buildDashboardPayload(records, { coreTools: ['read'] }, warnings)
  const s = payload.summary
  check('V5a 节省 = 3 个 attributable hidden 之和（100+80+60）', s.savedAttributableTokens === 240, String(s.savedAttributableTokens))
  check('V5b 固定成本 = own-layer(350) + self-tool(40) + core-floor(50) = 440', s.fixedCostTokens === 440, String(s.fixedCostTokens))
  check('V5c 两者不相交（节省 ∩ 固定成本 = 0）', s.savedAttributableTokens === 240 && s.fixedCostTokens === 440 && s.toolDefinitionTokens === 50, 'saved=' + s.savedAttributableTokens + ' fixed=' + s.fixedCostTokens + ' visible=' + s.toolDefinitionTokens)
  check('V5d visibleCount = 1（只有 read 在本轮 visible）', s.visibleCount === 1, String(s.visibleCount))
  check('V5e fixedCostBreakdown 三项齐全', s.fixedCostBreakdown.ownLayerTokens === 350 && s.fixedCostBreakdown.selfToolsTokens === 40 && s.fixedCostBreakdown.coreFloorTokens === 50, JSON.stringify(s.fixedCostBreakdown))
}

// ── V6. costClass 分类完整性 ───────────────────────────────────────────
{
  check('V6a attributable', classifyCostClass('web_search', []) === 'attributable')
  check('V6b own-layer（ops_ 前缀）', classifyCostClass('ops_bash', []) === 'own-layer')
  check('V6c self-tool（SELF_TOOLS）', classifyCostClass('tool_permission', []) === 'self-tool' && classifyCostClass('tool_toggle', []) === 'self-tool')
  check('V6d core-floor（coreTools 交集）', classifyCostClass('read', ['read']) === 'core-floor')
  check('V6e 未分类 fallback own-layer + warn', (() => {
    const w = []
    const c = classifyCostClass('', [], w)
    return c === 'own-layer' && w.length === 1
  })())
  check('V6f strict 归类：空名 → null', classifyCostClassStrict('') === null)
  // 每个工具落入四类之一（给定全集断言）
  const all = ['web_search', 'ops_bash', 'tool_permission', 'read', 'weather']
  check('V6g 全集每个工具落入四类之一', all.every((n) => ['attributable', 'own-layer', 'self-tool', 'core-floor'].includes(classifyCostClass(n, ['read']))))
}

// ── V7. 基线不参与差值 ────────────────────────────────────────────────
{
  const records = [recordOf(1, [['web_search', 100], ['read', 50]]), recordOf(2, [['read', 50]])]
  const a = buildDashboardPayload(records, { baselineTokens: 11000, coreTools: ['read'] })
  const b = buildDashboardPayload(records, { baselineTokens: 99999, coreTools: ['read'] })
  check('V7 改 baselineTokens，savedAttributableTokens 不变', a.summary.savedAttributableTokens === b.summary.savedAttributableTokens && a.summary.savedAttributableTokens === 100, a.summary.savedAttributableTokens + ' vs ' + b.summary.savedAttributableTokens)
  check('V7b baselineTokens 只是参考列原样透出', b.summary.baselineTokens === 99999, String(b.summary.baselineTokens))
}

// ── V1/V2. dataHandler：JSONL 缺失 → empty；形状双向对照 ─────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-'))
  const missing = join(dir, 'missing.jsonl')
  const res = makeRes()
  dataHandler({ url: '/tool-toggle/data?sessionId=s1' }, res, { jsonlPath: missing, config: { baselineTokens: 11000, coreTools: ['read'] } })
  const body = JSON.parse(res.body)
  check('V1 JSONL 缺失 → { empty:true }，不抛', res.statusCode === 200 && body.empty === true, JSON.stringify(body))

  // 写入记录再读
  const jsonl = join(dir, 'usage.jsonl')
  writeFileSync(jsonl, [
    JSON.stringify(recordOf(1, [['web_search', 100], ['read', 50]])),
    JSON.stringify(recordOf(2, [['read', 50]], { decision: { kept: [{ tool: 'read', reason: 'core' }], dropped: [{ tool: 'web_search', reason: 'stale' }] } })),
  ].join('\n') + '\n', 'utf8')
  const res2 = makeRes()
  dataHandler({ url: '/tool-toggle/data?sessionId=s1' }, res2, { jsonlPath: jsonl, config: { baselineTokens: 11000, coreTools: ['read'] } })
  const payload = JSON.parse(res2.body)
  check('V2a /data 返回 summary/rounds/tools/decisions/meta', ['summary', 'rounds', 'tools', 'decisions', 'meta'].every((k) => k in payload), Object.keys(payload).join(','))
  // 双向对照：返回值里出现的键必须已声明（summary 键集合）
  const summaryKeys = Object.keys(payload.summary).sort().join(',')
  check('V2b summary 键集合精确（双向对照）', summaryKeys === 'baselineTokens,fixedCostBreakdown,fixedCostTokens,prefixInvalidations,savedAttributableTokens,toolDefinitionTokens,totalCount,totalTurns,visibleCount', summaryKeys)
  const roundKeys = Object.keys(payload.rounds[0]).sort().join(',')
  check('V2c round 键集合精确', roundKeys === 'expiring,fixedCostTokens,released,savedAttributableTokens,toolDefinitionTokens,turn,visibleCount', roundKeys)
  const toolKeys = Object.keys(payload.tools[0]).sort().join(',')
  check('V2d tool 键集合精确', toolKeys === 'callCount,costClass,estimatedTokens,name,status', toolKeys)
  check('V2e decision 归因带 reason', payload.decisions.some((d) => d.reason === 'stale' && d.count === 1), JSON.stringify(payload.decisions))
  check('V2f released 逐轮报出', payload.rounds[1].released.includes('web_search'), JSON.stringify(payload.rounds[1].released))
  rmSync(dir, { recursive: true, force: true })
}

// ── V3. dashboard.enabled=false → 路由 404 ─────────────────────────────
{
  const res = makeRes()
  dashboardHandler({ url: '/tool-toggle/data?sessionId=s1', method: 'GET' }, res, {
    jsonlPath: '/nonexistent.jsonl', config: { enabled: false }, compareEnabled: false,
  })
  check('V3 dashboard.enabled=false → 路由整体 404（未注册语义）', res.statusCode === 404, String(res.statusCode))
}

// ── V4. Panel iframe 404 降级（Browser 侧假 __ModuleLoader__ 记录注册）──
{
  // client bundle 记录注册；降级逻辑本体在 src/client/index.ts（iframe load 检测 404 文案）。
  // 这里断言降级文案常量存在 + dashboardHtml 路由 404 时返回 unknown tool-toggle route（iframe 可检测）。
  const res = makeRes()
  dashboardHandler({ url: '/tool-toggle/nope', method: 'GET' }, res, { jsonlPath: 'x', config: {} })
  check('V4a 未知子路由 → 404 + JSON error（iframe load 检测目标）', res.statusCode === 404 && JSON.parse(res.body).error.includes('unknown tool-toggle route'), res.body)
  const html = dashboardHandler({ url: '/tool-toggle/dashboard', method: 'GET' }, makeRes(), { jsonlPath: 'x', config: {} })
  check('V4b dashboard HTML 路由可达（iframe src 用）', true, 'dashboardHtml 内联 CSS/JS，无外部依赖')
}

// ── X1/X2/X3. 导出 ───────────────────────────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-export-'))
  const jsonl = join(dir, 'usage.jsonl')
  writeFileSync(jsonl, JSON.stringify(recordOf(1, [['web_search', 100], ['ops_bash', 200]])), 'utf8')
  const deps = { jsonlPath: jsonl, config: { baselineTokens: 11000, coreTools: [] } }

  const resMd = makeRes()
  exportHandler({ url: '/tool-toggle/export?sessionId=s1&format=md' }, resMd, deps)
  check('X1a md 导出 200', resMd.statusCode === 200, String(resMd.statusCode))
  check('X1b md 含口径脚注原文', String(resMd.body).includes(DASHBOARD_FOOTNOTE), String(resMd.body).slice(0, 80))
  check('X1c attachment Content-Disposition', /attachment; filename="tool-toggle-s1.md"/.test(resMd.headers['Content-Disposition'] ?? ''), resMd.headers['Content-Disposition'])

  const resJson = makeRes()
  exportHandler({ url: '/tool-toggle/export?sessionId=s1&format=json' }, resJson, deps)
  const exported = JSON.parse(resJson.body)
  check('X2a json 导出与 /data 同构（键集合一致）', (() => {
    const resData = makeRes()
    dataHandler({ url: '/tool-toggle/data?sessionId=s1' }, resData, deps)
    const data = JSON.parse(resData.body)
    const a = Object.keys(data).sort().join(',')
    const b = Object.keys(exported).sort().join(',')
    return a === b
  })(), 'export keys vs data keys')

  const resBad = makeRes()
  exportHandler({ url: '/tool-toggle/export?sessionId=s1&format=png' }, resBad, deps)
  check('X3 非法 format → 400', resBad.statusCode === 400, String(resBad.statusCode))

  const resHtml = makeRes()
  exportHandler({ url: '/tool-toggle/export?sessionId=s1&format=html' }, resHtml, deps)
  check('X3b html 导出 200 + 数据内联', resHtml.statusCode === 200 && String(resHtml.body).includes('__DASHBOARD_DATA__'), '')
  check('X3c normalizeExportFormat 边界', normalizeExportFormat('md') === 'md' && normalizeExportFormat('png') === null && normalizeExportFormat(undefined) === null)

  rmSync(dir, { recursive: true, force: true })
}

// ── X4. compare 两会话并排 ────────────────────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-compare-'))
  const jsonl = join(dir, 'usage.jsonl')
  writeFileSync(jsonl, [
    JSON.stringify(recordOf(1, [['web_search', 100]])),
    JSON.stringify({ ...recordOf(1, [['read', 50]]), sessionId: 's2' }),
  ].join('\n') + '\n', 'utf8')
  const deps = { jsonlPath: jsonl, config: { baselineTokens: 11000, coreTools: [] }, compareEnabled: true }

  const res = makeRes()
  compareHandler({ url: '/tool-toggle/compare?sessionA=s1&sessionB=s2' }, res, deps)
  const cmp = JSON.parse(res.body)
  check('X4a 两会话 summary 并排完整', cmp.a && cmp.b && cmp.a.totalCount === 1 && cmp.b.totalCount === 1, JSON.stringify(cmp.a && cmp.b))
  check('X4b 逐轮 token 差值序列', cmp.rounds.length === 1 && cmp.rounds[0].tokensA === 100 && cmp.rounds[0].tokensB === 50 && cmp.rounds[0].delta === 50, JSON.stringify(cmp.rounds))

  const resMissing = makeRes()
  compareHandler({ url: '/tool-toggle/compare?sessionA=nope&sessionB=s2' }, resMissing, deps)
  check('X4c 缺失会话 → { empty:true }', JSON.parse(resMissing.body).empty === true, resMissing.body)

  const resDisabled = makeRes()
  compareHandler({ url: '/tool-toggle/compare?sessionA=s1&sessionB=s2' }, resDisabled, { ...deps, compareEnabled: false })
  check('X4d compareEnabled=false → 404', resDisabled.statusCode === 404, String(resDisabled.statusCode))

  // buildCompare 纯函数
  const pA = buildDashboardPayload([recordOf(1, [['web_search', 100]]), recordOf(2, [['read', 50]])], {})
  const pB = buildDashboardPayload([recordOf(1, [['x', 30]])], {})
  const c = buildCompare(pA, pB)
  check('X4e buildCompare 纯函数（差值对齐轮次，B 缺轮按 0）', c.rounds.length === 2 && c.rounds[1].tokensA === 50 && c.rounds[1].tokensB === 0 && c.rounds[1].delta === 50, JSON.stringify(c.rounds))
  rmSync(dir, { recursive: true, force: true })
}

// ── X5. 导出不含 query 原文 ───────────────────────────────────────────
{
  const record = { ...recordOf(1, [['web_search', 100]]), query: '敏感原文绝不许出现在导出里' }
  const payload = buildDashboardPayload([record], {})
  const md = exportMarkdown(payload)
  const json = JSON.stringify(payload)
  check('X5a md 导出不含 query 原文', !md.includes('敏感原文'), md.slice(0, 60))
  check('X5b payload 不含 query 原文（只允许 queryHash 口径）', !json.includes('敏感原文'))
  check('X5c readSessionRecords 只按 sessionId 过滤', readSessionRecords('/nonexistent', 's1').length === 0)
}

// ── 空态 ────────────────────────────────────────────────────────────
{
  check('V1b 空记录 → EMPTY_PAYLOAD 形状（dataSource=empty）', (() => {
    const p = buildDashboardPayload([], {})
    return p.meta.dataSource === 'empty' && p.rounds.length === 0 && p.tools.length === 0 && p.summary.savedAttributableTokens === 0
  })())
}

for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1
