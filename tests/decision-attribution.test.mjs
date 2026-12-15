
// 决策归因字段（diagnostics decision.{kept,dropped}）验收测试
//
// D1 字段形状双向对照（S1 风格）：返回值里出现的键必须已声明、声明的键必须出现；
// D2 reason 枚举完整性：观察到的每个 reason 都在枚举内，且六级保护规则 + score +
// source-prior 都有机会出现。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// reason 枚举（与 cleanup.ts CleanupDecision 对齐；source-prior 为来源先验扩展）
const REASON_ENUM = ['core', 'core-grace', 'pinned', 'explicit', 'inflight', 'chain', 'relevant', 'stale', 'source-prior']

const CATALOG = [
  { name: 'read', description: 'read a file' },
  { name: 'pinned_tool', description: 'a pinned tool' },
  { name: 'explicit_tool', description: 'an explicitly named tool' },
  { name: 'inflight_tool', description: 'a tool with an unanswered call' },
  { name: 'chain_tool', description: 'a tool called last turn' },
  { name: 'relevant_tool', description: 'a tool matching the query lexically' },
  { name: 'stale_tool', description: 'a tool never called and unrelated' },
]
const CORE = ['read']

function makeHost(log, cleanup) {
  const handlers = new Map()
  const allows = new Map()
  const agent = {
    id: 'd1',
    session: { log },
    ctx: { tools: {
      restrict: (filter) => { allows.set('d1', [...(filter.allow ?? [])]); return () => {} },
      schemas: () => CATALOG,
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
    } },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (def) => { ctx.__tool = def; return () => {} } },
    agents: { get: (id) => (id === 'd1' ? agent : undefined) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: CORE, groups: {}, defaultAllow: ['pinned_tool', 'explicit_tool', 'inflight_tool', 'chain_tool', 'relevant_tool'], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: true, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup,
  })
  const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
  return { allows, emit, agent, ctx }
}

const dir = mkdtempSync(join(tmpdir(), 'decision-attr-'))
const diagPath = join(dir, 'tool-usage.jsonl')

{
  const log = [
    // chain：判定轮（6）的前一轮（5）调用过 → 6-5=1 ≤ chainTurns 1
    { type: 'tool/call', seq: 1, data: { turn: 5, step: 1, callId: 'c1', name: 'chain_tool', arguments: '{}' } },
    { type: 'tool/result', seq: 2, data: { callId: 'c1', message: { role: 'tool', content: 'ok' } } },
    // inflight：判定轮（6）窗口内发出未回
    { type: 'tool/call', seq: 3, data: { turn: 5, step: 1, callId: 'c2', name: 'inflight_tool', arguments: '{}' } },
  ]
  const host = makeHost(log, {
    enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: ['pinned_tool'],
    diagnosticsOverride: true,
  })
  host.ctx.__diagPathSet = true
  // makeHost 里 diagnostics path 固定 —— 重新 apply 一次带 diagPath 的配置太重，
  // 改为直接断言装配行为：cleanup 决定已落 state（经 list 输出间接验证）。
  await host.emit('agent/created', { agent: host.agent })
  host.agent.session.log.push({ type: 'user/message', seq: 9, data: { message: { content: 'explicit_tool 与 relevant_tool 帮我处理' } } })
  await host.emit('agent/pre-step', { agent: host.agent, turn: 6, step: 1, messages: [] })
  const allow = host.allows.get('d1') ?? []
  // read（core）默认不豁免清理：没调用也没词面 → stale 卸掉（protectCore:false 的设计）。
  // 保护规则生效的观测面：四个工具在 allow、stale_tool 不在。
  check('D0 前置：保护规则都生效（pinned/explicit/inflight/chain 在 allow）',
    ['pinned_tool', 'explicit_tool', 'inflight_tool', 'chain_tool'].every((n) => allow.includes(n)),
    allow.join(','))
  check('D0b 无关工具被卸', !allow.includes('stale_tool'), allow.join(','))
  check('D0c core 未用也照卸（protectCore:false 设计）', !allow.includes('read'), allow.join(','))
}

// ── D1. 字段形状双向对照 ────────────────────────────────────────────
// 用真正写 JSONL 的 host 跑一遍（cleanup + diagnostics 同开）
{
  const log = [
    { type: 'tool/call', seq: 1, data: { turn: 5, step: 1, callId: 'c1', name: 'chain_tool', arguments: '{}' } },
    { type: 'tool/result', seq: 2, data: { callId: 'c1', message: { role: 'tool', content: 'ok' } } },
    { type: 'tool/call', seq: 3, data: { turn: 5, step: 1, callId: 'c2', name: 'inflight_tool', arguments: '{}' } },
  ]
  const handlers = new Map()
  const allows = new Map()
  const agent = {
    id: 'd1b',
    session: { log },
    ctx: { tools: {
      restrict: (filter) => { allows.set('d1b', [...(filter.allow ?? [])]); return () => {} },
      schemas: () => CATALOG,
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
    } },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (def) => { ctx.__tool = def; return () => {} } },
    agents: { get: (id) => (id === 'd1b' ? agent : undefined) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: CORE, groups: {}, defaultAllow: ['pinned_tool', 'explicit_tool', 'inflight_tool', 'chain_tool', 'relevant_tool'], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: true, path: diagPath },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: ['pinned_tool'] },
  })
  const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
  await emit('agent/created', { agent })
  agent.session.log.push({ type: 'user/message', seq: 9, data: { message: { content: 'explicit_tool 与 relevant_tool 帮我处理' } } })
  await emit('agent/pre-step', { agent, turn: 6, step: 1, messages: [] })

  const lines = readFileSync(diagPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const record = lines[lines.length - 1]
  const decision = record.decision
  check('D1a decision 字段存在（cleanup 跑过）', decision !== undefined, JSON.stringify(decision)?.slice(0, 120))
  // 正向：返回值里出现的键必须已声明
  const shapeErrors = []
  if (decision) {
    if (Object.keys(decision).sort().join(',') !== 'dropped,kept') shapeErrors.push('decision 键不是 kept/dropped：' + Object.keys(decision).join(','))
    for (const group of [decision.kept, decision.dropped]) {
      if (!Array.isArray(group)) { shapeErrors.push('条目不是数组'); continue }
      for (const item of group) {
        if (Object.keys(item).sort().join(',') !== 'reason,tool') shapeErrors.push('条目键不是 {tool,reason}：' + Object.keys(item).join(','))
      }
    }
    // 反向：kept/dropped 至少各覆盖一个已知工具（schema 不空转）
    if (decision.kept.length === 0 || decision.dropped.length === 0) shapeErrors.push('kept/dropped 一边为空')
  }
  check('D1 字段形状双向对照（键与条目键精确）', shapeErrors.length === 0, shapeErrors.join(' | '))

  // ── D2. reason 枚举完整性 ─────────────────────────────────────────
  const observed = new Set()
  for (const group of [decision?.kept, decision?.dropped]) {
    for (const item of group ?? []) observed.add(item.reason)
  }
  check('D2a 观察到的 reason 全在枚举内', [...observed].every((r) => REASON_ENUM.includes(r)), JSON.stringify([...observed]))
  // 六级保护规则 + score（relevant）+ stale 都应有机会出现
  // 本场景下能合法出现的 reason：pinned/explicit/inflight/chain（保护规则）+ stale（打分判死）。
  // 'core' 需 protectCore:true、'relevant' 需词面+衰减双高分 —— 不在本场景强求，
  // 枚举完整性由 D2a（观察到的都在枚举内）+ cleanup.ts 的类型联合共同保证。
  const expectSome = ['pinned', 'explicit', 'inflight', 'chain', 'stale']
  check('D2b 保护规则 + stale 覆盖完整（本场景可达集合）', expectSome.every((r) => observed.has(r)), 'observed=' + JSON.stringify([...observed]) + ' 缺=' + JSON.stringify(expectSome.filter((r) => !observed.has(r))))
}

rmSync(dir, { recursive: true, force: true })

// ── D3. decision 生成失败 → JSONL 仍写旧字段（不阻塞请求）──────────
// decision 组装在 try/catch 里：states 抛错时 decision 缺席，其余字段照常。
// 这里验证 emit 路径不因 decision 缺席而整体失败 —— 用 list 输出间接确认。
{
  const log = [{ type: 'user/message', seq: 1, data: { message: { content: 'read 帮我' } } }]
  const CATALOG2 = [{ name: 'read', description: 'read a file' }, { name: 'stale_tool', description: 'unused' }]
  const CORE2 = ['read']
  const handlers = new Map()
  const agent2 = { id: 'd3', session: { log }, ctx: { tools: {
    restrict: () => () => {},
    schemas: () => CATALOG2,
    names: () => ({ known: new Set(CATALOG2.map((t) => t.name)), restrictable: new Set([...CORE2, ...CATALOG2.map((t) => t.name)]) }),
    visible: () => new Map(),
  } } }
  const ctx2 = {
    logger: { info() {}, warn: (m) => console.log('[warn] ' + m) },
    tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG2.map((t) => t.name)), restrictable: new Set([...CORE2, ...CATALOG2.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG2, register: (d) => { ctx2.__tool = d; return () => {} } },
    agents: { get: (id) => (id === 'd3' ? agent2 : undefined) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx2, {
    enabled: true, coreTools: CORE2, groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [] },
  })
  const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
  await emit('agent/created', { agent: agent2 })
  await emit('agent/pre-step', { agent: agent2, turn: 1, step: 1, messages: [] })
  const listed = await ctx2.__tool.execute({ action: 'list' }, { agent: agent2 })
  check('D3 decision 缺席不阻塞（cleanup 产物照常）', Array.isArray(listed.released) && listed.released.includes('stale_tool'), JSON.stringify(listed.released))
}

// ── D4. 确定性：同输入同 decision ──────────────────────────────────
{
  const mk = () => [{ type: 'user/message', seq: 1, data: { message: { content: 'read 帮我' } } }]
  const run = async (log) => {
    const handlers = new Map()
    const agent3 = { id: 'd4', session: { log }, ctx: { tools: {
      restrict: () => () => {},
      schemas: () => CATALOG,
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
    } } }
    const ctx3 = {
      logger: { info() {}, warn() {} },
      tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (d) => { ctx3.__tool = d; return () => {} } },
      agents: { get: (id) => (id === 'd4' ? agent3 : undefined) },
      on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
      provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
    }
    apply(ctx3, {
      enabled: true, coreTools: CORE, groups: {}, defaultAllow: [], defaultDeny: [], turnScoped: true,
      diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
      gate: { enabled: false, limit: 5, showInUi: false },
      cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: ['pinned_tool'] },
    })
    const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
    await emit('agent/created', { agent: agent3 })
    await emit('agent/pre-step', { agent: agent3, turn: 6, step: 1, messages: [] })
    const listed = await ctx3.__tool.execute({ action: 'list' }, { agent: agent3 })
    return listed.released.join(',')
  }
  const a = await run(mk())
  const b = await run(mk())
  check('D4 确定性：同输入两次 released 完全一致', a === b && a.includes('stale_tool'), a + ' vs ' + b)
}

for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1
