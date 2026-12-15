
// cleanup 与 expiry 的「在用」口径对齐验收测试
//
// E1 expiry active（结果未回、仍在驻留窗口）+ cleanup 词面分低 → 工具保留；
// E2 expiry 队列空（结果已回）+ 词面分低 → 正常卸。
//
// 隔离手法：构造「history 已把调用判过期出 pending、但 expiry 队列仍在驻留」的
// 窗口 —— call 在 turn 1 未回，cleanup 在 turn 4：
//   history pending 窗口 = pendingExpiryTurns(2)：4-1=3 > 2 → 已过期、不在 pending；
//   expiry 队列驻留 = stableTurns(2)+retention(2)=4：4-1=3 < 4 → 仍在队列。
// 没有对齐时 cleanup 看不到它在飞 → 卸；对齐后 inflight 保护 → 保留。
import { apply } from '../lib/index.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

const CATALOG = [
  { name: 'read', description: 'read a file' },
  { name: 'flying_tool', description: 'a tool with an unanswered call' },
  { name: 'idle_tool', description: 'a tool never called' },
]
const CORE = ['read']

function makeHost(log) {
  const handlers = new Map()
  const allows = new Map()
  const agent = {
    id: 'e1',
    session: { log },
    ctx: { tools: {
      restrict: (filter) => { allows.set('e1', [...(filter.allow ?? [])]); return () => {} },
      schemas: () => CATALOG,
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
    } },
  }
  const ctx = {
    logger: { info: (m) => console.log('INFO ' + m), warn() {} },
    tools: { restrict: () => () => {}, names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }), visible: () => new Map(), schemas: () => CATALOG, register: (def) => { ctx.__tool = def; return () => {} } },
    agents: { get: (id) => (id === 'e1' ? agent : undefined) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: CORE, groups: {}, defaultAllow: ['flying_tool'], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: false, path: '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protect: [] },
  })
  const emit = async (event, payload) => { const list = handlers.get(event) ?? []; let i = 0; const next = async () => { if (i >= list.length) return { kind: 'enter', messages: [] }; const l = list[i]; i += 1; return l(payload, next) }; return next() }
  return { allows, emit, agent, ctx }
}

// ── E1. expiry active（history 已判过期、队列仍在）→ 保留 ─────────────
{
  // turn 1 发出未回（callId c9）；turn 4 清理：history pending 已过期、expiry 队列仍在驻留
  const log = [
    { type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'c9', name: 'flying_tool', arguments: '{}' } },
  ]
  const host = makeHost(log)
  await host.emit('agent/created', { agent: host.agent })
  await host.emit('agent/pre-step', { agent: host.agent, turn: 4, step: 1, messages: [] })
  // 「保留」的观测面 = cleanup 的 released：inflight 保护让它不进 forceDenied。
  // （allow 层面 expiry 因结果超期未回 deny 它是另一条管线的正确行为 ——
  //   callId 生命周期说「这个调用还没回来」，deny 是 expiry 的职责。）
  const listed = await host.ctx.__tool.execute({ action: 'list' }, { agent: host.agent })
  check('E1 expiry active + cleanup 词面分低 → 不进 released（inflight 对齐生效）',
    !(listed.released ?? []).includes('flying_tool'), JSON.stringify(listed.released))
  check('E1b 从未调用的对照工具照卸（进 released）', (listed.released ?? []).includes('idle_tool'), JSON.stringify(listed.released))
  check('E1c expiring 报出该工具（expiry 队列仍 active）', (listed.expiring ?? []).includes('flying_tool'), JSON.stringify(listed.expiring))
}

// ── E2. expiry 队列空（结果已回）→ 正常卸 ────────────────────────────
{
  const log = [
    { type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'c9', name: 'flying_tool', arguments: '{}' } },
    { type: 'tool/result', seq: 2, data: { callId: 'c9', message: { role: 'tool', content: 'ok' } } },
  ]
  const host = makeHost(log)
  await host.emit('agent/created', { agent: host.agent })
  await host.emit('agent/pre-step', { agent: host.agent, turn: 4, step: 1, messages: [] })
  const allow = host.allows.get('e1') ?? []
  check('E2 expiry 队列空 + 词面分低 → 正常卸', !allow.includes('flying_tool'), allow.join(','))
  const listed = await host.ctx.__tool.execute({ action: 'list' }, { agent: host.agent })
  check('E2b expiring 为空（结果已回）', (listed.expiring ?? []).length === 0, JSON.stringify(listed.expiring))
}

// ── E3. 词面相关 → 保留（与 expiry 无关，双路径都活）──────────────────
{
  const log = [
    { type: 'tool/call', seq: 1, data: { turn: 4, step: 1, callId: 'c9', name: 'flying_tool', arguments: '{}' } },
    { type: 'tool/result', seq: 2, data: { callId: 'c9', message: { role: 'tool', content: 'ok' } } },
  ]
  const host = makeHost(log)
  await host.emit('agent/created', { agent: host.agent })
  host.agent.session.log.push({ type: 'user/message', seq: 9, data: { message: { content: 'flying_tool 帮我处理' } } })
  await host.emit('agent/pre-step', { agent: host.agent, turn: 5, step: 1, messages: [] })
  const allow = host.allows.get('e1') ?? []
  check('E3 词面命中 → 保留（explicit 保护不依赖 expiry）', allow.includes('flying_tool'), allow.join(','))
}

for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1
