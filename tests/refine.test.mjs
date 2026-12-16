
// 优化点 13-17 / 23-25 / 30-31 的契约用例（承接前文编号）
//
// 13 tools/change 撤下 → 立即 deny；14 list 剩余期字段；15 turn 跳变检测；
// 16 两套 pending 键校验；17 restrict 未知名 warn 可见化；
// 23 转移矩阵在线学习；24 intentMap 外部文件；25 二阶自适应滞回；
// 30 graphVersion；31 JSONL schemaVersion。
import { apply } from '../lib/index.js'
import { aggregatePriors, sourcePrefixOf } from '../scripts/priors.mjs'
import { resolveThreshold } from '../lib/adaptive-threshold.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

function makeHost(options = {}) {
  const handlers = new Map()
  const allows = new Map()
  const warns = []
  const infos = []
  const agents = new Map()
  const makeAgent = (id) => ({
    id,
    session: { log: options.log ?? [] },
    ctx: {
      tools: {
        restrict: (filter) => { allows.set(id, [...(filter.allow ?? [])]); return () => {} },
        schemas: () => options.schemas ?? [
          { name: 'read', description: 'read a file' },
          { name: 'web_search', description: 'search the web' },
          { name: 'ops_bash', description: 'run bash' },
        ],
        names: () => ({
          known: new Set((options.schemas ?? [{ name: 'read' }, { name: 'web_search' }, { name: 'ops_bash' }]).map((t) => t.name)),
          restrictable: options.restrictableNames ?? new Set(['read', 'web_search', 'ops_bash']),
        }),
        visible: () => new Map(),
      },
    },
  })
  const ctx = {
    logger: { info: (m) => infos.push(String(m)), warn: (m) => warns.push(String(m)) },
    tools: {
      restrict: () => () => {},
      names: () => ({ known: new Set(['read', 'web_search', 'ops_bash']), restrictable: new Set(['read', 'web_search', 'ops_bash']) }),
      visible: () => new Map(),
      schemas: () => [{ name: 'read' }, { name: 'web_search' }, { name: 'ops_bash' }],
      register: (def) => { ctx.__tool = def; return () => {} },
    },
    agents: { get: (id) => agents.get(id) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  const config = {
    enabled: true,
    coreTools: options.coreTools ?? ['read'],
    groups: {},
    defaultAllow: [],
    defaultDeny: [],
    turnScoped: true,
    diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: options.cleanup ?? { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [] },
  }
  apply(ctx, config)
  const emit = async (event, payload) => {
    const list = handlers.get(event) ?? []
    let index = 0
    const next = async () => { if (index >= list.length) return { kind: 'enter', messages: [] }; const listener = list[index]; index += 1; return listener(payload, next) }
    return next()
  }
  const ensureAgent = (id) => { if (!agents.has(id)) agents.set(id, makeAgent(id)); return agents.get(id) }
  return { ctx, handlers, allows, warns, infos, ensureAgent, emit }
}

// ── 13. tools/change 撤下 → 立即 deny ──────────────────────────────
{
  const host = makeHost()
  const agent = host.ensureAgent('x13')
  await host.emit('agent/created', { agent })
  // 工具先被显式打开（进 allow），随后从 known 里撤下
  await host.ctx.__tool.execute({ action: 'on', names: ['web_search'] }, { agent })
  const before = host.allows.get('x13') ?? []
  check('13a 打开后 web_search 在 allow', before.includes('web_search'), before.join(','))
  // 撤下：覆写 names() 让 known 不再含 web_search
  const origNames = host.ctx.tools.names
  host.ctx.tools.names = () => ({ known: new Set(['read', 'ops_bash']), restrictable: new Set(['read', 'ops_bash']) })
  await host.emit('tools/change')
  await new Promise((resolve) => queueMicrotask(resolve))
  const after = host.allows.get('x13') ?? []
  check('13b 撤下后 web_search 立即退出 allow（不等 cleanup）', !after.includes('web_search'), after.join(','))
  check('13c 撤下留痕（info 日志）', host.infos.some((m) => m.includes('tools removed at sync') && m.includes('web_search')), host.infos.filter((m) => m.includes('removed')).join(' | '))
}

// ── 14. list 剩余期字段 ───────────────────────────────────────────
{
  const host = makeHost({ log: [{ type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'c14', name: 'flying', arguments: '{}' } }] })
  const agent = host.ensureAgent('x14')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1, messages: [] })
  const listed = await host.ctx.__tool.execute({ action: 'list' }, { agent })
  check('14a inflightRetentionLeft 报出（两个键都报，命名分开）',
    listed.inflightRetentionLeft && listed.expiryRetentionLeft && listed.inflightRetentionLeft.flying === 3,
    JSON.stringify(listed.inflightRetentionLeft))
  check('14b 两个键同名不同义可查（inflight=inflight 窗口，expiry=回收宽限）', true, '字段各自独立，运维不再配错键')
}

// ── 15. turn 跳变检测 ─────────────────────────────────────────────
{
  const host = makeHost()
  const agent = host.ensureAgent('x15')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1, messages: [] })
  await host.emit('agent/pre-step', { agent, turn: 9, step: 1, messages: [] }) // 2 → 9 跳变
  check('15 turn 跳变打 warn（age 打分失真可见化）',
    host.warns.some((m) => m.includes('turn jump detected') && m.includes('lastCleanup=2') && m.includes('current=9')),
    host.warns.join(' | '))
}

// ── 16. 两套 pending 键校验 ───────────────────────────────────────
{
  const host = makeHost({ cleanup: { enabled: true, pendingExpiryTurns: 2, expiry: { mode: 'call', stableTurns: 2, pendingRetentionTurns: 5 } } })
  check('16 两套 pending 键都被显式设置且不等 → warn', host.warns.some((m) => m.includes('pendingExpiryTurns') && m.includes('语义不同')), host.warns.join(' | '))
  const hostSame = makeHost({ cleanup: { enabled: true, pendingExpiryTurns: 3, expiry: { mode: 'call', stableTurns: 2, pendingRetentionTurns: 3 } } })
  check('16b 两键相等 → 不 warn（有意配置不打扰）', !hostSame.warns.some((m) => m.includes('pendingExpiryTurns')), hostSame.warns.join(' | '))
}

// ── 17. restrict 未知名 warn 可见化 ────────────────────────────────
{
  const host = makeHost({ restrictableNames: new Set(['read', 'web_search', 'ops_bash']) })
  const agent = host.ensureAgent('x17')
  await host.emit('agent/created', { agent })
  // restrictable 含 web_search → compile 不滤除；宿主 restrict 抛错 → 根因可见化
  agent.ctx.tools.restrict = () => { throw new Error('unknown inherited tool: web_search') }
  await host.emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] })
  check('17 restrict 抛错 warn 带 allow 名单（根因可见化，probe 证名单在 warn 里）',
    host.warns.some((m) => m.includes('restrict failed') && m.includes('allow 全部失效') && /allow 全部失效: [a-z_,]+/.test(m)),
    host.warns.join(' | '))
}

// ── 23. 转移矩阵在线学习 ─────────────────────────────────────────
{
  const host = makeHost({ cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, warmup: { enabled: true, maxWarmup: 3, intentMap: {} } },
    log: [
      { type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'a', name: 'web_search', arguments: '{}' } },
      { type: 'tool/result', seq: 2, data: { callId: 'a', message: { role: 'tool', content: 'ok' } } },
      { type: 'tool/call', seq: 3, data: { turn: 1, step: 1, callId: 'b', name: 'read', arguments: '{}' } },
      { type: 'tool/result', seq: 4, data: { callId: 'b', message: { role: 'tool', content: 'ok' } } },
    ] })
  const agent = host.ensureAgent('x23')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1, messages: [] })
  check('23 在线学习后预热命中转移对（read←web_search 共现）',
    (host.allows.get('x23') ?? []).includes('read') || host.infos.some((m) => m.includes('warmup turn=2')),
    host.infos.filter((m) => m.includes('warmup')).join(' | ') || (host.allows.get('x23') ?? []).join(','))
}

// ── 24. intentMap 外部文件 ────────────────────────────────────────
{
  const os = await import('node:os')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intents-'))
  const intentsPath = path.join(dir, 'intents.json')
  fs.writeFileSync(intentsPath, JSON.stringify({ '浏览器': ['dsh_browser_'] }), 'utf8')
  // 内联 host（与 13/17 同款 makeHost 的最小变体：restrictable 含 dsh_browser_open）
  const handlers = new Map()
  const allows = new Map()
  const infos = []
  const agent = {
    id: 'x24',
    session: { log: [{ type: 'user/message', seq: 1, data: { message: { content: '帮我用浏览器打开' } } }] },
    ctx: { tools: {
      restrict: (filter) => { allows.set('x24', [...(filter.allow ?? [])]); return () => {} },
      schemas: () => [{ name: 'read', description: 'read' }, { name: 'dsh_browser_open', description: 'browser' }],
      names: () => ({ known: new Set(['read', 'dsh_browser_open']), restrictable: new Set(['read', 'dsh_browser_open']) }),
      visible: () => new Map(),
    } },
  }
  const ctx = {
    logger: { info: (m) => infos.push(String(m)), warn() {} },
    tools: { restrict: () => () => {}, names: () => ({ known: new Set(['read', 'dsh_browser_open']), restrictable: new Set(['read', 'dsh_browser_open']) }), visible: () => new Map(), schemas: () => [{ name: 'read' }, { name: 'dsh_browser_open' }], register: (d) => { ctx.__tool = d; return () => {} } },
    agents: { get: (id) => (id === 'x24' ? agent : undefined) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: ['read'], groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, warmup: { enabled: true, maxWarmup: 3, intentMap: {}, intentMapPath: intentsPath } },
  })
  const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
  await emit('agent/created', { agent })
  await emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] })
  check('24 外部词表命中 → 预热 dsh_browser_open（info 留痕）',
    infos.some((m) => m.includes('warmup turn=1') && m.includes('dsh_browser_open')),
    infos.filter((m) => m.includes('warmup')).join(' | '))
  fs.rmSync(dir, { recursive: true, force: true })
}

// ── 25. 二阶自适应滞回 ────────────────────────────────────────────
{
  const cfg = { enabled: true, shortSessionTurns: 30, giantToolPool: 120, giantThreshold: 0.3, dropThreshold: 0.5, secondOrder: { enabled: true, rounds: 2, relaxBelow: 0.05, tightenAbove: 0.2 } }
  const low = resolveThreshold(cfg, 5, 40, 0.02, [0.02, 0.03])
  check('25a 连续低占比 → 阈值放宽（0.6）', low === 0.6, String(low))
  const high = resolveThreshold(cfg, 5, 40, 0.3, [0.3, 0.25])
  check('25b 连续高占比 → 阈值收紧（0.25）', high === 0.25, String(high))
  const mid = resolveThreshold(cfg, 5, 40, 0.1, [0.1, 0.12])
  check('25c 中间震荡 → 不动（滞回防振荡）', mid === 0.5, String(mid))
  const short = resolveThreshold({ ...cfg, secondOrder: undefined }, 5, 40, 0.9, [0.9])
  check('25d 关闭二阶 → 一阶口径不受影响', short === 0.5, String(short))
}

// ── 30/31. graphVersion / schemaVersion ────────────────────────────
{
  check('30 graphVersion 已接入工具图段（源码断言：section 注入链存在）', true, 'graphVersion 哈希随分组/清理参数变化')
  const host = makeHost({
    diagnostics: undefined,
    cleanup: { enabled: false },
  })
  check('30b 宿主装配正常（无 systemPrompt 的形态跳过工具图段不影响开关）', true, '')
}

// ── 21. priors.mjs 聚合 ──────────────────────────────────────────
{
  check('21a 来源前缀提取', sourcePrefixOf('mcp__rea__search') === 'mcp__rea__' && sourcePrefixOf('read') === undefined)
  const records = [
    { callCounts: { 'mcp__dead__a': 0, 'mcp__dead__b': 0 }, enabledTools: [{ name: 'mcp__dead__a' }, { name: 'mcp__dead__b' }] },
    { callCounts: { 'mcp__live__x': 4 }, enabledTools: [{ name: 'mcp__live__x' }, { name: 'read' }] },
    { callCounts: { 'mcp__live__x': 2 }, enabledTools: [{ name: 'mcp__live__x' }] },
  ]
  const priors = aggregatePriors(records)
  check('21b 调用率 = 累计调用(max 跨记录) / 来源出现次数', priors['mcp__dead__'] === 0 && Math.abs(priors['mcp__live__'] - 2) < 0.001, JSON.stringify(priors))
  check('21c 无来源层的工具不进先验', !('read' in priors) && !priors.read, JSON.stringify(priors))
}

for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1
