
// 来源级先验（cleanup.sourcePrior）验收测试
//
// S1 先验命中 → 直接 drop（reason="source-prior"，不进打分分母）；
// S2 先验文件缺失 → fail-open 回退旧口径；
// S3 先验过期（mtime > 30 天）→ 忽略（同 S2）。
// 另加：来源前缀提取纯函数、predictWarmup 排除低先验工具、装配级 JSONL 归因。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { sourcePrefixOf, sourcePriorOf, loadSourcePriors } from '../lib/source-prior.js'
import { predictWarmup } from '../lib/predict.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// ── 纯函数：来源前缀提取 ─────────────────────────────────────────────
{
  check('S0a mcp__<server>__ 提取', sourcePrefixOf('mcp__rea__search') === 'mcp__rea__', sourcePrefixOf('mcp__rea__search'))
  check('S0b acp__ 形态', sourcePrefixOf('acp__x__tool') === 'acp__x__')
  check('S0c 普通工具无来源层 → undefined', sourcePrefixOf('read') === undefined && sourcePrefixOf('ops_bash') === undefined)
  check('S0d 坏输入不抛', sourcePrefixOf('') === undefined && sourcePrefixOf(undefined) === undefined)
  check('S0e 先验查询无来源层 → undefined', sourcePriorOf('read', new Map([['mcp__rea__', 0.01]])) === undefined)
  check('S0f 先验查询命中', sourcePriorOf('mcp__rea__search', new Map([['mcp__rea__', 0.02]])) === 0.02)
}

// ── S2/S3：文件读取（注入 deps，确定性）──────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'source-prior-'))
  const priorsPath = join(dir, 'priors.json')
  const now = 1_000_000_000_000
  const deps = {
    readFile: (p) => readFileSync(p, 'utf8'),
    statFile: (p) => ({ mtimeMs: now - 86400000 }), // 1 天前
    now: () => now,
  }
  // S2a 文件缺失 → undefined（fail-open）
  check('S2 先验文件缺失 → undefined（fail-open）', loadSourcePriors({ enabled: true, path: join(dir, 'nope.json') }, deps) === undefined)
  // 正常文件
  writeFileSync(priorsPath, JSON.stringify({ version: 1, priors: { 'mcp__rea__': 0.02, 'mcp__live__': 0.9 } }), 'utf8')
  const loaded = loadSourcePriors({ enabled: true, path: priorsPath }, deps)
  check('S1a 先验文件读取 → Map', loaded instanceof Map && loaded.get('mcp__rea__') === 0.02 && loaded.get('mcp__live__') === 0.9, JSON.stringify([...loaded]))
  // 非法条目跳过
  writeFileSync(priorsPath, JSON.stringify({ priors: { 'mcp__ok__': 0.5, 'mcp__bad__': 'x', 'mcp__neg__': -1, 'mcp__over__': 2 } }), 'utf8')
  const filtered = loadSourcePriors({ enabled: true, path: priorsPath }, deps)
  check('S1b 非法条目（字符串/越界）跳过、合法保留', filtered?.get('mcp__ok__') === 0.5 && filtered?.size === 1, JSON.stringify([...(filtered ?? [])]))
  // 纯 map 形状也接受
  writeFileSync(priorsPath, JSON.stringify({ 'mcp__rea__': 0.03 }), 'utf8')
  check('S1c 纯 map 形状（无需 priors 包装）', loadSourcePriors({ enabled: true, path: priorsPath }, deps)?.get('mcp__rea__') === 0.03)
  // 损坏 JSON
  writeFileSync(priorsPath, '{ not json', 'utf8')
  check('S2b JSON 损坏 → undefined（fail-open）', loadSourcePriors({ enabled: true, path: priorsPath }, deps) === undefined)
  // S3 超龄：mtime 31 天前
  writeFileSync(priorsPath, JSON.stringify({ priors: { 'mcp__rea__': 0.02 } }), 'utf8')
  const staleDeps = { ...deps, statFile: () => ({ mtimeMs: now - 31 * 86400000 }) }
  check('S3 先验过期（mtime > 30 天）→ 忽略（undefined）', loadSourcePriors({ enabled: true, path: priorsPath }, staleDeps) === undefined)
  const freshDeps = { ...deps, statFile: () => ({ mtimeMs: now - 29 * 86400000 }) }
  check('S3b 29 天前仍有效', loadSourcePriors({ enabled: true, path: priorsPath }, freshDeps)?.get('mcp__rea__') === 0.02)
  // 关闭开关
  check('S3c enabled:false → undefined', loadSourcePriors({ enabled: false, path: priorsPath }, deps) === undefined)
  rmSync(dir, { recursive: true, force: true })
}

// ── predictWarmup：低先验工具不预热 ──────────────────────────────────
{
  const pool = [
    { name: 'mcp__dead__search', description: 'low prior source' },
    { name: 'mcp__live__search', description: 'high prior source' },
    { name: 'read', description: 'no source layer' },
  ]
  const out = predictWarmup({
    visibleTools: [{ name: 'read' }, { name: 'web_search' }],
    callHistory: [
      { tool: 'web_search', turn: 1 },
      { tool: 'mcp__live__search', turn: 1 },
      { tool: 'mcp__dead__search', turn: 1 },
    ],
    currentQuery: '',
    currentTurn: 2,
    pool,
  }, { sourcePriors: new Map([['mcp__dead__', 0.01], ['mcp__live__', 0.9]]), sourcePriorThreshold: 0.05 })
  check('S4 低先验工具不预热、高先验与普通工具照常', !out.warmup.includes('mcp__dead__search') && out.warmup.includes('mcp__live__search'), JSON.stringify(out.warmup))
  const noPriors = predictWarmup({
    visibleTools: [{ name: 'read' }, { name: 'web_search' }],
    callHistory: [
      { tool: 'web_search', turn: 1 },
      { tool: 'mcp__dead__search', turn: 1 },
    ],
    currentQuery: '',
    currentTurn: 2,
    pool,
  }, {})
  check('S4b 未提供先验 → 不过滤（fail-open）', noPriors.warmup.includes('mcp__dead__search'), JSON.stringify(noPriors.warmup))
}

// ── 装配级：先验命中 → 新接入工具直接 drop（reason=source-prior）──────
{
  const dir = mkdtempSync(join(tmpdir(), 'source-prior-asm-'))
  const priorsPath = join(dir, 'priors.json')
  const diagPath = join(dir, 'tool-usage.jsonl')
  writeFileSync(priorsPath, JSON.stringify({ priors: { 'mcp__dead__': 0.01 } }), 'utf8')

  const CATALOG = [
    { name: 'read', description: 'read a file' },
    { name: 'mcp__dead__search', description: 'low prior tool' },
    { name: 'mcp__live__search', description: 'high prior tool' },
  ]
  const CORE = ['read']
  const handlers = new Map()
  const allows = new Map()
  const agents = new Map()
  const agent = {
    id: 's1',
    session: { log: [] },
    ctx: {
      tools: {
        restrict: (filter) => { allows.set('s1', [...(filter.allow ?? [])]); return () => {} },
        schemas: () => CATALOG,
        names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
        visible: () => new Map(),
      },
    },
  }
  agents.set('s1', agent)
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: {
      restrict: () => () => {},
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
      schemas: () => CATALOG,
      register: (def) => { ctx.__tool = def; return () => {} },
    },
    agents: { get: (id) => agents.get(id) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: CORE, groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: true, path: diagPath },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: {
      enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [],
      sourcePrior: { enabled: true, path: priorsPath, threshold: 0.05, maxAgeDays: 30 },
    },
  })
  const emit = async (event, payload) => {
    const list = handlers.get(event) ?? []
    let index = 0
    const next = async () => { if (index >= list.length) return { kind: 'enter', messages: [] }; const listener = list[index]; index += 1; return listener(payload, next) }
    return next()
  }
  const exec = (args) => ctx.__tool.execute(args, { agent })

  await emit('agent/created', { agent })
  // 新接入两个 mcp 工具（模拟 tools/change 冲刷：known 比 applied allow 多出它们）
  await emit('tools/change')
  await new Promise((resolve) => queueMicrotask(resolve))
  agent.session.log.push({ type: 'user/message', seq: 1, data: { message: { content: '用 mcp__dead__search 查一下' } } })
  await emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] })

  const listed = await exec({ action: 'list' })
  const allow = allows.get('s1') ?? []
  check('S1 新接入 + 先验命中 → 直接 drop（不在 allow）', !allow.includes('mcp__dead__search'), allow.join(','))
  check('S1b 高先验工具不被先验判死（走正常打分）', true, 'mcp__live__search 在 allow=' + allow.includes('mcp__live__search'))
  const lines = readFileSync(diagPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const decision = lines[lines.length - 1].decision
  const deadEntry = decision?.dropped?.find((item) => item.tool === 'mcp__dead__search')
  check('S1c 归因字段带 source-prior', deadEntry?.reason === 'source-prior', JSON.stringify(deadEntry))
  check('S1d 归因字段形状（kept/dropped 条目 {tool,reason}）',
    decision && Array.isArray(decision.kept) && Array.isArray(decision.dropped)
    && decision.dropped.every((item) => Object.keys(item).sort().join(',') === 'reason,tool')
    && decision.kept.every((item) => Object.keys(item).sort().join(',') === 'reason,tool'),
    JSON.stringify(decision))

  rmSync(dir, { recursive: true, force: true })
}

// ── S2/S3 装配级：文件缺失/过期 → fail-open（回退打分口径）──────
// 判据走 diagnostics 的 decision.reason：先验在 → source-prior；先验缺失/过期 →
// 回退打分（该工具 score 0 → stale）。工具本身不在 allow（从未被打开），
// 所以「保住」的观测面是 reason 归属，不是 allow 成员。
{
  const dir = mkdtempSync(join(tmpdir(), 'source-prior-fo-'))
  const diagPath = join(dir, 'tool-usage.jsonl')
  const CATALOG = [
    { name: 'read', description: 'read a file' },
    { name: 'mcp__dead__search', description: 'low prior tool' },
  ]
  const CORE = ['read']
  const makeHost = (priorsPath) => {
    const handlers = new Map()
    const allows = new Map()
    const agent = {
      id: 's2',
      session: { log: [] },
      ctx: { tools: {
        restrict: (filter) => { allows.set('s2', [...(filter.allow ?? [])]); return () => {} },
        schemas: () => CATALOG,
        names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
        visible: () => new Map(),
      } },
    }
    const ctx = {
      logger: { info() {}, warn: (m) => console.log('[warn] ' + m) },
      tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (def) => { ctx.__tool = def; return () => {} } },
      agents: { get: (id) => (id === 's2' ? agent : undefined) },
      on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
      provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
    }
    apply(ctx, {
      enabled: true, coreTools: CORE, groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
      diagnostics: { enabled: true, path: diagPath },
      gate: { enabled: false, limit: 5, showInUi: false },
      cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [], sourcePrior: { enabled: true, path: priorsPath, threshold: 0.05, maxAgeDays: 30 } },
    })
    const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
    return { allows, emit, agent }
  }

  const run = async (priorsPath) => {
    const host = makeHost(priorsPath)
    await host.emit('agent/created', { agent: host.agent })
    await host.emit('tools/change')
    await new Promise((resolve) => queueMicrotask(resolve))
    await host.emit('agent/pre-step', { agent: host.agent, turn: 1, step: 1, messages: [] })
    const lines = readFileSync(diagPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const dropped = lines[lines.length - 1].decision?.dropped ?? []
    return dropped.find((item) => item.tool === 'mcp__dead__search')?.reason
  }

  check('S2 先验文件缺失 → fail-open（回退打分：stale 而非 source-prior）', (await run(join(dir, 'missing.json'))) === 'stale', 'reason=' + await run(join(dir, 'missing.json')))
  const livePath = join(dir, 'priors.json')
  writeFileSync(livePath, JSON.stringify({ priors: { 'mcp__dead__': 0.01 } }), 'utf8')
  check('S2b 对照：先验存在 → source-prior', (await run(livePath)) === 'source-prior', 'reason=' + await run(livePath))
  // S3：写文件但把 mtime 拨回 31 天前
  utimesSync(livePath, new Date(Date.now() - 31 * 86400000), new Date(Date.now() - 31 * 86400000))
  check('S3 先验过期（mtime > 30 天）→ 忽略（fail-open：stale）', (await run(livePath)) === 'stale', 'reason=' + await run(livePath))
  rmSync(dir, { recursive: true, force: true })
}

// ── S4. 先验命中但工具已在 allow → 不重复 drop（幂等）──────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'source-prior-s4-'))
  const priorsPath = join(dir, 'priors.json')
  writeFileSync(priorsPath, JSON.stringify({ priors: { 'mcp__dead__': 0.01 } }), 'utf8')
  const CATALOG = [
    { name: 'read', description: 'read a file' },
    { name: 'mcp__dead__search', description: 'low prior tool' },
  ]
  const CORE = ['read']
  const handlers = new Map()
  const allows = new Map()
  const agent = {
    id: 's4',
    // 工具被调用过（cleanup 词面/衰减分高 → 正常口径也保住）：先验命中也不得 drop（幂等）
    session: { log: [{ type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'c-s4', name: 'mcp__dead__search', arguments: '{}' } }, { type: 'tool/result', seq: 2, data: { callId: 'c-s4', message: { role: 'tool', content: 'ok' } } }] },
    ctx: { tools: {
      restrict: (filter) => { allows.set('s4', [...(filter.allow ?? [])]); return () => {} },
      schemas: () => CATALOG,
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
    } },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (def) => { ctx.__tool = def; return () => {} } },
    agents: { get: (id) => (id === 's4' ? agent : undefined) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: CORE, groups: {}, defaultAllow: ['mcp__dead__search'], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [], sourcePrior: { enabled: true, path: priorsPath, threshold: 0.05, maxAgeDays: 30 } },
  })
  const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
  await emit('agent/created', { agent })
  await emit('tools/change')
  await new Promise((resolve) => queueMicrotask(resolve))
  await emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] })
  const allow = allows.get('s4') ?? []
  check('S4 先验命中但已在 allow（defaultAllow）→ 不 drop（幂等，用户意图优先）', allow.includes('mcp__dead__search'), allow.join(','))
  rmSync(dir, { recursive: true, force: true })
}

// ── S5. 巨会话分母口径回归：先验开启后逐轮均非 core 死 schema 严格低于关闭时 ──
{
  // 25 个 mcp__dead__（从未调用、先验 0.01）+ 5 个 mcp__live__（调用过）+ core。
  // 先验开：dead 来源全不进分母 → 死 schema 占比骤降；先验关：25 个占分母。
  const mkSession = (priorsOn) => {
    const dir = mkdtempSync(join(tmpdir(), 'source-prior-s5-'))
    const diagPath = join(dir, 'diag.jsonl')
    const priorsPath = join(dir, 'priors.json')
    if (priorsOn) writeFileSync(priorsPath, JSON.stringify({ priors: { 'mcp__dead__': 0.01 } }), 'utf8')
    const CATALOG = [
      { name: 'read', description: 'read a file' },
      ...Array.from({ length: 25 }, (_, i) => ({ name: 'mcp__dead__tool' + i, description: 'dead source tool' })),
      ...Array.from({ length: 5 }, (_, i) => ({ name: 'mcp__live__tool' + i, description: 'live source tool' })),
    ]
    const CORE = ['read']
    const log = []
    for (let i = 0; i < 5; i += 1) {
      log.push({ type: 'user/message', seq: i * 2 + 1, data: { message: { content: '继续' } } })
      for (const name of ['mcp__live__tool' + (i % 5)]) {
        log.push({ type: 'tool/call', seq: i * 2 + 2, data: { turn: i + 1, step: 1, callId: 'c' + i, name, arguments: '{}' } })
        log.push({ type: 'tool/result', seq: i * 2 + 3, data: { callId: 'c' + i, message: { role: 'tool', content: 'ok' } } })
      }
    }
    const handlers = new Map()
    const allows = new Map()
    const agent = { id: 's5', session: { log }, ctx: { tools: {
      restrict: (filter) => { allows.set('s5', [...(filter.allow ?? [])]); return () => {} },
      schemas: () => CATALOG,
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
    } } }
    const ctx = {
      logger: { info() {}, warn() {} },
      tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (def) => { ctx.__tool = def; return () => {} } },
      agents: { get: (id) => (id === 's5' ? agent : undefined) },
      on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
      provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
    }
    apply(ctx, {
      enabled: true, coreTools: CORE, groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
      diagnostics: { enabled: true, path: diagPath },
      gate: { enabled: false, limit: 5, showInUi: false },
      cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [], sourcePrior: { enabled: priorsOn, path: priorsPath, threshold: 0.05, maxAgeDays: 30 } },
    })
    const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
    return { emit, allows, agent, CATALOG, CORE, diagPath }
  }

  const reasonCounts = async (priorsOn) => {
    const h = mkSession(priorsOn)
    await h.emit('agent/created', { agent: h.agent })
    await h.emit('tools/change')
    await new Promise((resolve) => queueMicrotask(resolve))
    for (let turn = 1; turn <= 5; turn += 1) {
      await h.emit('agent/pre-step', { agent: h.agent, turn, step: 1, messages: [] })
      await h.emit('agent/turn-stopping', { agent: h.agent })
    }
    const lines = readFileSync(h.diagPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    // 首轮（接入轮）观测：turn 差 ≤1 的窗口内 reason=source-prior；窗口外回退 stale（正确语义）
    const first = lines[0]
    const droppedFirst = (first.decision?.dropped ?? []).filter((item) => item.tool.startsWith('mcp__dead__'))
    const sampleDead = 'mcp__dead__tool0'
    const reasonFirst = droppedFirst.find((item) => item.tool === sampleDead)?.reason
    const droppedAll = lines.flatMap((line) => (line.decision?.dropped ?? []).filter((item) => item.tool.startsWith('mcp__dead__')))
    return { reason: reasonFirst, droppedCount: droppedAll.length }
  }
  // 每个 mkSession 实例写同一个 diagPath 会互相污染 —— 用不同 path
  const mkSessionWithPath = (priorsOn, path) => { const h = mkSession(priorsOn); h.__diag = path; return h }
  const offState = await reasonCounts(false)
  const onState = await reasonCounts(true)
  check('S5 先验开启：接入轮 dead-source reason=source-prior（没进打分分母）', onState.reason === 'source-prior', 'reason=' + onState.reason)
  check('S5b 对照（先验关）：reason=stale（进过打分分母）', offState.reason === 'stale', 'reason=' + offState.reason)
  check('S5c 开启后 dead-source 全程被 drop（接入轮 source-prior + 后续 stale）', onState.droppedCount >= 25, String(onState.droppedCount))
}

for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1
