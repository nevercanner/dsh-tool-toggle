
// 自适应 dropThreshold（cleanup.adaptiveThreshold，默认关闭）验收测试
//
// 纯函数（A1–A3 + 边界）与装配后接线（adaptive 开启时 runCleanup 真的把解析出的
// 阈值喂给 planCleanup）两层。断言风格与 cleanup.test.mjs 一致。
import { apply } from '../lib/index.js'
import { resolveThreshold, SHORT_SESSION_THRESHOLD } from '../lib/adaptive-threshold.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

const BASE = {
  enabled: true,
  shortSessionTurns: 30,
  giantToolPool: 120,
  giantThreshold: 0.3,
  dropThreshold: 0.5,
}

// ── A1. 短会话 → 0.5 ────────────────────────────────────────────────
{
  const t = resolveThreshold({ ...BASE, enabled: true }, 5, 40)
  check('A1 短会话（turn < 30 且工具数 < 120）→ 0.5', t === SHORT_SESSION_THRESHOLD && t === 0.5, String(t))
  const edge = resolveThreshold({ ...BASE, enabled: true }, 29, 119)
  check('A1b 边界内（turn=29 / 工具=119）仍是短会话 0.5', edge === 0.5, String(edge))
}

// ── A2. 巨会话 → giantThreshold ─────────────────────────────────────
{
  const longTurn = resolveThreshold({ ...BASE, enabled: true }, 31, 40)
  check('A2 turn ≥ 30 → giantThreshold 0.3', longTurn === 0.3, String(longTurn))
  const bigPool = resolveThreshold({ ...BASE, enabled: true }, 5, 150)
  check('A2b 工具数 ≥ 120 → giantThreshold 0.3（即使 turn 短）', bigPool === 0.3, String(bigPool))
  const boundary = resolveThreshold({ ...BASE, enabled: true }, 30, 40)
  check('A2c turn=30 不满足 turn < 30 → giantThreshold', boundary === 0.3, String(boundary))
}

// ── A3. 关闭时恒返回配置值 ──────────────────────────────────────────
{
  const off = resolveThreshold({ ...BASE, enabled: false }, 5, 40)
  check('A3 enabled:false → 恒返回配置 dropThreshold（0.5）', off === 0.5, String(off))
  const noFlag = resolveThreshold(BASE, 5, 40)
  check('A3b 缺省 enabled（undefined）→ 恒返回配置值', noFlag === 0.5, String(noFlag))
  const custom = resolveThreshold({ ...BASE, enabled: false, dropThreshold: 0.42 }, 99, 999)
  check('A3c 关闭时自定义配置值原样返回（0.42）', custom === 0.42, String(custom))
}

// ── A4. 配置缺省字段防御 ────────────────────────────────────────────
{
  const t = resolveThreshold({ enabled: true }, 5, 40)
  check('A4 缺省字段按默认值（短会话仍 0.5）', t === 0.5, String(t))
  const g = resolveThreshold({ enabled: true, giantThreshold: 0.25 }, 500, 500)
  check('A4b 巨会话用配置 giantThreshold（0.25）', g === 0.25, String(g))
}

// ── W1. 装配后：adaptive 开启真的把解析值喂给 planCleanup ────────────
//
// 证据构造：候选工具 marginal 的 score 落在 (0.3, 0.5) 区间 ——
//   score = 0.5×lexical(0) + 0.5×recency；recency = 1 − age/(lookback+1)
//   age=2（turn 9 调用过，判定在 turn 11；age 2 > chainTurns 1，出链不被 chain 保护）、lookback=9 → recency=1−2/10=0.8 → score=0.4
// 短会话（adaptive on）→ 阈值 0.5 → 0.4 < 0.5 → 卸；
// 配置 0.3（adaptive off 或巨会话）→ 0.4 ≥ 0.3 → 留。
// 同一份 usage/query 只翻 adaptive 配置，allow 必须跟着翻。
{
  const CATALOG = [
    { name: 'read', description: 'read a file' },
    { name: 'marginal', description: 'a tool that is somewhat relevant' },
    { name: 'dead_tool', description: 'never used at all' },
  ]
  const CORE = ['read']
  const log = [
    { type: 'tool/call', seq: 1, data: { turn: 9, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 2, data: { callId: 'c1', message: { role: 'tool', content: 'ok' } } },
    { type: 'tool/call', seq: 3, data: { turn: 9, step: 1, callId: 'c2', name: 'marginal', arguments: '{}' } },
    { type: 'tool/result', seq: 4, data: { callId: 'c2', message: { role: 'tool', content: 'ok' } } },
  ]
  const baseCleanup = { enabled: true, lookbackTurns: 9, dropThreshold: 0.3, protect: [] }

  const makeHost = (cleanup) => {
    const handlers = new Map()
    const allows = new Map()
    const agent = {
      id: 'w1b',
      session: { log },
      ctx: {
        tools: {
          restrict: (filter) => { allows.set('w1b', [...(filter.allow ?? [])]); return () => {} },
          schemas: () => CATALOG,
          names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
          visible: () => new Map(),
        },
      },
    }
    const ctx = {
      logger: { info() {}, warn() {} },
      tools: {
        restrict: () => () => {},
        names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
        visible: () => new Map(),
        schemas: () => CATALOG,
        register: (def) => { ctx.__tool = def; return () => {} },
      },
      agents: { get: (id) => (id === 'w1b' ? agent : undefined) },
      on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
      provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
    }
    apply(ctx, {
      enabled: true, coreTools: CORE, groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
      diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
      gate: { enabled: false, limit: 5, showInUi: false },
      cleanup,
    })
    const emit = async (event, payload) => {
      const list = handlers.get(event) ?? []
      let index = 0
      const next = async () => { if (index >= list.length) return { kind: 'enter', messages: [] }; const listener = list[index]; index += 1; return listener(payload, next) }
      return next()
    }
    return { allows, emit, agent, ctx }
  }

  // cleanup 的产物是 forceDenied（released）：候选工具无论在不在 allow 里都参与打分，
  // 阈值高低直接决定 marginal 进不进 released —— 这就是「阈值真的被喂给了 planCleanup」的证据。
  const run = async (cleanup) => {
    const h = makeHost(cleanup)
    await h.emit('agent/created', { agent: h.agent })
    await h.emit('agent/pre-step', { agent: h.agent, turn: 11, step: 1, messages: [] })
    const listed = await h.ctx.__tool.execute({ action: 'list' }, { agent: h.agent })
    return { released: listed.released ?? [], allow: (h.allows.get('w1b') ?? []).filter((n) => n !== 'tool_permission' && n !== 'tool_toggle') }
  }

  const shortRun = await run({ ...baseCleanup, adaptiveThreshold: { enabled: true, shortSessionTurns: 30, giantToolPool: 120, giantThreshold: 0.3 } })
  check('W1a 短会话 adaptive on：阈值 0.5 → marginal（score 0.4）进 released', shortRun.released.includes('marginal'), JSON.stringify(shortRun.released))
  check('W1b 短会话 adaptive on：dead_tool（score 0）也进 released', shortRun.released.includes('dead_tool'), JSON.stringify(shortRun.released))

  const offRun = await run({ ...baseCleanup, adaptiveThreshold: { enabled: false, shortSessionTurns: 30, giantToolPool: 120, giantThreshold: 0.3 } })
  check('W1c adaptive off：阈值 0.3 → marginal（score 0.4）不进 released', !offRun.released.includes('marginal'), JSON.stringify(offRun.released))
  check('W1c-b adaptive off：dead_tool 仍进 released（阈值低不等于全保）', offRun.released.includes('dead_tool'), JSON.stringify(offRun.released))

  const giantRun = await run({ ...baseCleanup, adaptiveThreshold: { enabled: true, shortSessionTurns: 5, giantToolPool: 120, giantThreshold: 0.3 } })
  check('W1d turn ≥ shortSessionTurns → 巨会话阈值 0.3 → marginal 不进 released', !giantRun.released.includes('marginal'), JSON.stringify(giantRun.released))
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.extra ? ` — ${r.extra}` : ''}`)
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
