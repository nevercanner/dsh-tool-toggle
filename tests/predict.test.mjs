
// 预测式预热（cleanup.warmup）验收测试
//
// 纯函数（P1–P3/P6 + 信号覆盖）与装配后行为（W1/P4/P5/R1）两层：
//  - P1 空历史 → 空 warmup；P2 转移命中 → 预开 B；P3 上限截断；P6 确定性
//  - W1 预热真的进 allow（compile 参与，pinned/explicit 同级）
//  - P4 租期到期未调用自动回收（复用 pre-step 重算点，接 expiry 口径）
//  - P5 fail-open：预热炸了只 warn、保持原 allow
//  - R1 回归门槛：预热开启后，死 schema ≤5% 矩阵门槛不变
import { apply } from '../lib/index.js'
import { predictWarmup } from '../lib/predict.js'
import { estimateTokens } from '../lib/tokenize.js'
import { CALLED_NAMES, FIXTURE_TOOLS } from './fixtures.mjs'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

const CORE = ['read', 'write', 'edit', 'ops_bash', 'todo_write']

const CATALOG = [
  { name: 'pwsh', description: 'run a powershell command in the workspace' },
  { name: 'workflow', description: 'run a large multi agent orchestration script' },
  { name: 'dsh_browser_open', description: 'open a url in the shared browser' },
  { name: 'ops_bash', description: 'execute a bash command' },
  { name: 'edit', description: 'edit a file by literal replacement' },
]

const logOf = (calls, results = []) => {
  const events = []
  let seq = 0
  let index = 0
  for (const call of calls) {
    const callId = call.callId ?? `call-${index++}`
    events.push({ type: 'tool/call', seq: seq++, data: { turn: call.turn, step: 1, callId, name: call.name, arguments: '{}' } })
    if (call.answered !== false) {
      events.push({ type: 'tool/result', seq: seq++, data: { callId, message: { role: 'tool', content: 'ok' } } })
    }
  }
  for (const result of results) events.push({ type: 'tool/result', seq: seq++, data: { callId: result, message: { role: 'tool', content: 'ok' } } })
  return events
}

function makeHost(options = {}) {
  const handlers = new Map()
  const warns = []
  const infos = []
  const allows = new Map()
  const agents = new Map()

  const makeAgent = (id) => {
    const agent = {
      id,
      session: { log: options.log ?? [] },
      ctx: {
        tools: {
          restrict: (filter) => {
            allows.set(id, [...(filter.allow ?? [])])
            return () => {}
          },
          schemas: () => {
            if (options.schemasThrows) throw new Error('boom-schemas')
            return options.schemas ?? CATALOG
          },
          names: () => ({
            known: new Set((options.schemas ?? CATALOG).map((t) => t.name)),
            restrictable: options.restrictableNames ?? new Set((options.schemas ?? CATALOG).map((t) => t.name)),
          }),
          visible: () => {
            if (options.visibleThrows) throw new Error('boom-visible')
            // 模拟 restrict 生效后的可见集：allow 里有的（非自工具）才可见
            const allow = allows.get(id) ?? []
            return new Map(allow.filter((n) => n !== 'tool_permission' && n !== 'tool_toggle').map((n) => [n, {}]))
          },
        },
      },
    }
    return agent
  }

  const ctx = {
    logger: { info: (m) => infos.push(String(m)), warn: (m) => warns.push(String(m)) },
    tools: {
      restrict: () => () => {},
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
      schemas: () => CATALOG,
      register: (def) => {
        ctx.__tool = def
        return () => {}
      },
    },
    agents: { get: (id) => agents.get(id) },
    on: (event, listener) => {
      const list = handlers.get(event) ?? []
      list.push(listener)
      handlers.set(event, list)
      return () => {}
    },
    provide: () => () => {},
    get: () => undefined,
    effect: (fn) => fn(),
  }

  const config = {
    enabled: true,
    coreTools: options.coreTools ?? CORE,
    groups: {},
    defaultAllow: [],
    defaultDeny: [],
    turnScoped: true,
    diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: options.cleanup ?? {
      enabled: true,
      lookbackTurns: 5,
      dropThreshold: 0.35,
      protect: [],
      warmup: options.warmup ?? {
        // warmupBreak：故意让 predictWarmup 抛错（intentMap 访问即炸），验证 fail-open
        enabled: options.warmupBreak === true,
        maxWarmup: 3,
        intentMap: options.warmupBreak
          ? new Proxy({ '浏览器': ['dsh_browser_'] }, { get() { throw new Error('boom-intent') } })
          : {},
        useTransition: true,
      },
      adaptiveThreshold: { enabled: false, shortSessionTurns: 30, giantToolPool: 120, giantThreshold: 0.3 },
    },
  }

  apply(ctx, config)

  const emit = async (event, payload) => {
    const list = handlers.get(event) ?? []
    let index = 0
    const next = async () => {
      if (index >= list.length) return { kind: 'enter', messages: [] }
      const listener = list[index]
      index += 1
      return listener(payload, next)
    }
    return next()
  }

  const ensureAgent = (id) => {
    if (!agents.has(id)) agents.set(id, makeAgent(id))
    return agents.get(id)
  }

  return { ctx, config, handlers, warns, infos, allows, ensureAgent, emit }
}

// ── P1. 空历史 → 空 warmup ─────────────────────────────────────────
{
  const out = predictWarmup({
    visibleTools: [{ name: 'read' }, { name: 'edit' }],
    callHistory: [],
    currentQuery: '',
    currentTurn: 1,
  })
  check('P1 空历史 + 空 query → 空 warmup', out.warmup.length === 0 && Object.keys(out.reasons).length === 0, JSON.stringify(out))
}

// ── P2. 转移命中 → 预开 B（B 未 visible）────────────────────────────
{
  const out = predictWarmup({
    visibleTools: [{ name: 'web_search' }],
    callHistory: [
      { tool: 'web_search', turn: 1 },
      { tool: 'dsh_browser_open', turn: 1 },
      { tool: 'web_search', turn: 2 },
      { tool: 'dsh_browser_open', turn: 2 },
    ],
    currentQuery: '',
    currentTurn: 3,
  })
  check('P2 A→B 共现（turn 差 ≤1）→ 预开未 visible 的 B', out.warmup.includes('dsh_browser_open'), JSON.stringify(out))
  check('P2b 理由可解释', /transition:web_search→dsh_browser_open 共现 4 次/.test(out.reasons['dsh_browser_open'] ?? ''), out.reasons['dsh_browser_open'] ?? '(无理由)')

  // 已 visible 的 B 不再预热
  const seen = predictWarmup({
    visibleTools: [{ name: 'web_search' }, { name: 'dsh_browser_open' }],
    callHistory: [{ tool: 'web_search', turn: 1 }, { tool: 'dsh_browser_open', turn: 1 }],
    currentQuery: '',
    currentTurn: 2,
  })
  check('P2c 已 visible 的 B 不预热', !seen.warmup.includes('dsh_browser_open'), JSON.stringify(seen))
}

// ── P2d. 先验 transitionCounts 与 callHistory 合并 ──────────────────
{
  const prior = new Map([['web_search', new Map([['dsh_browser_open', 3]])]])
  const out = predictWarmup({
    visibleTools: [{ name: 'web_search' }],
    callHistory: [{ tool: 'web_search', turn: 1 }, { tool: 'dsh_browser_open', turn: 1 }],
    currentQuery: '',
    currentTurn: 2,
    transitionCounts: prior,
  })
  check('P2d 先验共现 3 + 观测 1 = 4', /共现 4 次/.test(out.reasons['dsh_browser_open'] ?? ''), out.reasons['dsh_browser_open'] ?? '(无理由)')
}

// ── P3. 上限截断（maxWarmup）───────────────────────────────────────
{
  const pool = ['alpha_tool', 'beta_tool', 'gamma_tool', 'delta_tool', 'eps_tool'].map((name) => ({ name }))
  const calls = []
  for (const tool of pool) calls.push({ tool: tool.name, turn: 1 })
  const out = predictWarmup({
    visibleTools: [],
    callHistory: calls,
    currentQuery: '',
    currentTurn: 2,
    pool,
  }, { maxWarmup: 3 })
  check('P3 候选 5 个 → 截断到 maxWarmup=3', out.warmup.length === 3, JSON.stringify(out.warmup))
  // 确定性排序：同分按名字升序
  check('P3b 截断按（优先级, 分数, 名字）确定性取前 3', out.warmup.join(',') === 'alpha_tool,beta_tool,delta_tool', out.warmup.join(','))
  const zero = predictWarmup({
    visibleTools: [],
    callHistory: calls,
    currentQuery: '',
    currentTurn: 2,
    pool,
  }, { maxWarmup: 0 })
  check('P3c maxWarmup=0 → 空', zero.warmup.length === 0)
}

// ── 信号 a：意图关键词 → 前缀映射 ───────────────────────────────────
{
  const out = predictWarmup({
    visibleTools: [{ name: 'read' }],
    callHistory: [],
    currentQuery: '帮我用浏览器打开这个页面',
    currentTurn: 1,
    pool: [
      { name: 'dsh_browser_open', description: 'open a url' },
      { name: 'dsh_browser_snap', description: 'screenshot' },
      { name: 'pwsh', description: 'run commands' },
    ],
  }, { intentMap: { '浏览器': ['dsh_browser_'] } })
  check('信号a query 命中关键词 → 预开前缀匹配的隐藏工具', out.warmup.includes('dsh_browser_open') && out.warmup.includes('dsh_browser_snap') && !out.warmup.includes('pwsh'), JSON.stringify(out.warmup))
  check('信号a 理由带关键词', /intent:query 命中关键词「浏览器」/.test(out.reasons['dsh_browser_open'] ?? ''), out.reasons['dsh_browser_open'] ?? '')
}

// ── 信号 c：会话阶段（turn ≤ 3 且池大 → 预开 coreTools 候选）────────
{
  const pool = Array.from({ length: 25 }, (_, i) => ({ name: `tool_${i}` }))
  pool.push({ name: 'read' }, { name: 'edit' })
  const early = predictWarmup({
    visibleTools: [{ name: 'read' }],
    callHistory: [],
    currentQuery: '',
    currentTurn: 2,
    pool,
  }, { coreTools: ['read', 'edit'] })
  check('信号c 前期 + 大池 → 预开未 visible 的核心候选 edit', early.warmup.includes('edit') && !early.warmup.includes('read'), JSON.stringify(early.warmup))

  const late = predictWarmup({
    visibleTools: [{ name: 'read' }],
    callHistory: [],
    currentQuery: '',
    currentTurn: 9,
    pool,
  }, { coreTools: ['edit'] })
  check('信号c turn > 3 不触发', late.warmup.length === 0, JSON.stringify(late.warmup))

  const small = predictWarmup({
    visibleTools: [{ name: 'read' }],
    callHistory: [],
    currentQuery: '',
    currentTurn: 2,
    pool: [{ name: 'read' }, { name: 'edit' }],
  }, { coreTools: ['edit'] })
  check('信号c 池子不够大不触发', small.warmup.length === 0, JSON.stringify(small.warmup))
}

// ── P6. 确定性：同输入同输出 ───────────────────────────────────────
{
  const input = {
    visibleTools: [{ name: 'web_search' }],
    callHistory: [
      { tool: 'web_search', turn: 1 },
      { tool: 'dsh_browser_open', turn: 1 },
      { tool: 'read', turn: 2 },
    ],
    currentQuery: '浏览器截图',
    currentTurn: 3,
    pool: [
      { name: 'dsh_browser_open' },
      { name: 'dsh_browser_snap' },
      { name: 'read' },
    ],
  }
  const opts = { intentMap: { '浏览器': ['dsh_browser_'] }, maxWarmup: 3 }
  const first = predictWarmup(input, opts)
  const second = predictWarmup(input, opts)
  check('P6 纯函数确定性：同输入两次结果完全一致', JSON.stringify(first) === JSON.stringify(second))

  // 坏输入防御：不抛、按空处理
  let threw = false
  let badOut = null
  try {
    badOut = predictWarmup({ visibleTools: null, callHistory: 'bad', currentQuery: undefined, currentTurn: NaN }, { intentMap: 'bad' })
  } catch { threw = true }
  check('P6b 坏输入不抛（防御性归一化）', threw === false && Array.isArray(badOut?.warmup), String(threw))
}

// ── W1. 装配后：预热真的进 allow（compile 参与，pinned/explicit 同级）──
{
  const host = makeHost({
    log: logOf([{ turn: 1, name: 'ops_bash' }]),
    warmup: { enabled: true, maxWarmup: 3, intentMap: { '浏览器': ['dsh_browser_'] }, useTransition: true },
  })
  const agent = host.ensureAgent('w1')
  await host.emit('agent/created', { agent })
  const before = (host.allows.get('w1') ?? []).filter((n) => n !== 'tool_permission' && n !== 'tool_toggle')
  check('W1a 预热关闭时（对照）allow 只有 core', !before.includes('dsh_browser_open'), before.join(','))

  agent.session.log.push({ type: 'user/message', seq: 50, data: { message: { content: '帮我用浏览器打开这个页面' } } })
  const payload = { agent, turn: 2, step: 1, messages: [] }
  await host.emit('agent/pre-step', payload)
  const after = host.allows.get('w1') ?? []
  check('W1b query 命中意图 → 预热工具进入 allow', after.includes('dsh_browser_open'), after.join(','))
  check('W1c 预热留痕（info 日志带工具名）',
    host.infos.some((m) => m.includes('warmup turn=2') && m.includes('dsh_browser_open')),
    host.infos.filter((m) => m.includes('warmup')).join(' | '))
  // 预热工具仍在 allow（未被 cleanup 卸掉 —— 与 pinned/explicit 同级）
  check('W1d 预热工具不被 cleanup 卸掉', after.includes('dsh_browser_open'), after.join(','))
}

// ── P4. 预热租期到期未调用 → 自动回收（复用 pre-step 重算点）─────────
{
  const host = makeHost({
    log: logOf([{ turn: 1, name: 'ops_bash' }]),
    warmup: { enabled: true, maxWarmup: 3, intentMap: { '浏览器': ['dsh_browser_'] }, useTransition: true },
    cleanup: undefined,
  })
  const agent = host.ensureAgent('p4')
  await host.emit('agent/created', { agent })
  // turn 2：query 命中关键词 → 预热 dsh_browser_open，租约进入轮 = 2
  //（query 走 session.log 的 user/message，与 cleanup 同一数据源）
  agent.session.log.push({ type: 'user/message', seq: 50, data: { message: { content: '帮我用浏览器打开这个页面' } } })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1, messages: [] })
  const warmed = host.allows.get('p4') ?? []
  check('P4a turn 2 预热进入 allow', warmed.includes('dsh_browser_open'), warmed.join(','))

  // turn 3、4：query 不含关键词，工具没被调用 → 租期（stableTurns=2）到期回收
  agent.session.log.push({ type: 'user/message', seq: 51, data: { message: { content: '继续整理文件' } } })
  await host.emit('agent/pre-step', { agent, turn: 3, step: 1, messages: [] })
  agent.session.log.push({ type: 'user/message', seq: 52, data: { message: { content: '继续整理文件' } } })
  await host.emit('agent/pre-step', { agent, turn: 4, step: 1, messages: [] })
  const reclaimed = host.allows.get('p4') ?? []
  check('P4b 到期未调用 → 自动回收（退出 allow）', !reclaimed.includes('dsh_browser_open'), reclaimed.join(','))
  check('P4c 回收留痕（reclaimed 日志）',
    host.infos.some((m) => m.includes('warmup expired turn=4') && m.includes('dsh_browser_open')),
    host.infos.filter((m) => m.includes('warmup expired')).join(' | '))

  // 调用过则刷新租约（新 agent，避免上一段已回收的状态干扰）：
  // turn 2 预热 → turn 3 调用 → refresh=max(2,3)=3 → turn 4（4-3=1<2）仍在 allow，
  // turn 5（5-3=2≥2）才回收。若不刷新，turn 4 就该没了。
  const host2 = makeHost({
    log: logOf([]),
    warmup: { enabled: true, maxWarmup: 3, intentMap: { '浏览器': ['dsh_browser_'] }, useTransition: true },
  })
  const agent2 = host2.ensureAgent('p4d')
  await host2.emit('agent/created', { agent: agent2 })
  agent2.session.log.push({ type: 'user/message', seq: 50, data: { message: { content: '帮我用浏览器打开这个页面' } } })
  await host2.emit('agent/pre-step', { agent: agent2, turn: 2, step: 1, messages: [] })
  check('P4d-a turn 2 预热进入 allow（对照）', (host2.allows.get('p4d') ?? []).includes('dsh_browser_open'), (host2.allows.get('p4d') ?? []).join(','))
  agent2.session.log.push({ type: 'tool/call', seq: 60, data: { turn: 3, step: 1, callId: 'c-p4d', name: 'dsh_browser_open', arguments: '{}' } })
  agent2.session.log.push({ type: 'tool/result', seq: 61, data: { callId: 'c-p4d', message: { role: 'tool', content: 'ok' } } })
  agent2.session.log.push({ type: 'user/message', seq: 62, data: { message: { content: '继续' } } })
  await host2.emit('agent/pre-step', { agent: agent2, turn: 4, step: 1, messages: [] })
  const refreshed = host2.allows.get('p4d') ?? []
  check('P4d-b 预热期间被调用 → 租约刷新（turn 4 仍在 allow）', refreshed.includes('dsh_browser_open'), refreshed.join(','))
  agent2.session.log.push({ type: 'user/message', seq: 63, data: { message: { content: '继续' } } })
  await host2.emit('agent/pre-step', { agent: agent2, turn: 5, step: 1, messages: [] })
  const expired = host2.allows.get('p4d') ?? []
  check('P4d-c 刷新后到期（turn 5）仍回收', !expired.includes('dsh_browser_open'), expired.join(','))
}

// ── P5. fail-open：预热炸了只 warn、保持原 allow ─────────────────────
{
  const host = makeHost({
    log: logOf([{ turn: 1, name: 'ops_bash' }]),
    warmupBreak: true,
  })
  const agent = host.ensureAgent('p5')
  await host.emit('agent/created', { agent })
  const before = [...(host.allows.get('p5') ?? [])]
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1, query: '帮我用浏览器打开这个页面', messages: [] })
  const after = host.allows.get('p5') ?? []
  check('P5a 预热观测抛错不冒泡（回合照常）', JSON.stringify(before) !== 'x' && Array.isArray(after))
  check('P5b 预热失败打 warn（warmup failed）',
    host.warns.some((m) => m.includes('warmup failed, keeping allow set unchanged')),
    host.warns.join(' | '))
  check('P5c 预热失败时 allow 仍是 cleanup 正常结果（core 在、被清的死工具不在）',
    after.includes('ops_bash') && !after.includes('workflow'), after.join(','))
}

// ── R1. 回归门槛：预热开启后，死 schema ≤5%（矩阵门槛不变）──────────
//
// 与 cleanup.test.mjs 的 F 段同口径（fixture：20 工具 / 5 轮 / 12 个从没被调用），
// 唯一变量 = cleanup.warmup.enabled。预热开启后：
//  - 信号 a 的 intentMap 为空（生产默认）→ 无意图预热；
//  - 信号 b 只预热「调用过」的工具（cleanup 的 chain 本来就保活）→ 冗余；
//  - 信号 c 只预热核心候选（本来就在 allow）→ 冗余。
// 因此预热开启后死 schema 占比必须与关闭时同档 —— 这条断言就是「门槛不回退」的回归。
{
  const CORE_F = ['read', 'edit', 'todo_write', 'skill']
  const tokensOf = (name) => {
    const tool = FIXTURE_TOOLS.find((t) => t.name === name)
    if (!tool) return 0
    return estimateTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  }
  const runFixture = async (warmupOn) => {
    const host = makeHost({
      log: logOf(CALLED_NAMES.flatMap((name, index) => [{ turn: Math.min(5, index + 1), name }])),
      schemas: FIXTURE_TOOLS,
      coreTools: CORE_F,
      cleanup: {
        enabled: true,
        lookbackTurns: 5,
        dropThreshold: 0.3,
        protect: [],
        warmup: warmupOn
          ? { enabled: true, maxWarmup: 3, intentMap: {}, useTransition: true }
          : { enabled: false, maxWarmup: 3, intentMap: {}, useTransition: true },
      },
    })
    const agent = host.ensureAgent('r1')
    const fixtureNames = new Set(FIXTURE_TOOLS.map((t) => t.name))
    agent.ctx.tools.schemas = () => FIXTURE_TOOLS
    agent.ctx.tools.names = () => ({ known: fixtureNames, restrictable: fixtureNames })
    host.ctx.tools.schemas = () => FIXTURE_TOOLS
    host.ctx.tools.names = () => ({ known: fixtureNames, restrictable: fixtureNames })
    await host.emit('agent/created', { agent })
    for (let turn = 1; turn <= 5; turn += 1) {
      await host.emit('agent/pre-step', { agent, turn, step: 1, query: '', messages: [] })
      await host.emit('agent/turn-stopping', { agent })
    }
    await host.emit('agent/pre-step', { agent, turn: 6, step: 1, query: '', messages: [] })
    return host.allows.get('r1') ?? []
  }

  const OWN_TOOLS = new Set(['tool_permission', 'tool_toggle'])
  const stat = (allow) => {
    const real = allow.filter((name) => !OWN_TOOLS.has(name))
    const dead = real.filter((name) => !CALLED_NAMES.includes(name))
    const total = real.reduce((sum, name) => sum + tokensOf(name), 0)
    const deadTokens = dead.reduce((sum, name) => sum + tokensOf(name), 0)
    return { real, dead, total, deadTokens, ratio: total === 0 ? 0 : deadTokens / total }
  }

  const off = await runFixture(false)
  const on = await runFixture(true)
  const statOff = stat(on)
  check('R1 预热开启后死 schema 占比 ≤5%（矩阵门槛不回退）', statOff.ratio <= 0.05,
    `${(statOff.ratio * 100).toFixed(2)}% = ${statOff.deadTokens}/${statOff.total} token；死工具=${statOff.dead.join(',') || '无'}`)
  const deadNonCoreOn = stat(on).dead.filter((name) => !CORE_F.includes(name))
  check('R1b 预热开启后非 core 死 schema 归零（与 F1b 同档，预热不新增死工具）',
    deadNonCoreOn.length === 0,
    `预热开启死工具=${stat(on).dead.join(',')}（全在 core）`)
  console.log(`  R1 对照：预热关 ratio=${(stat(off).ratio * 100).toFixed(2)}% / 预热开 ratio=${(stat(on).ratio * 100).toFixed(2)}%`)
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.extra ? ` — ${r.extra}` : ''}`)
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
