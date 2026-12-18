// 上下文管理工具常驻放行契约测试
//
// 病灶（v0.9.1 修复）：compress / decompress / search_context / acp_status
// （billion-context 的压缩链路工具）原本按普通工具参与 restrict —— 会话里没被
// 调用过就进清理候选、被 restrict 挡在请求工具面之外。billion-context 代理据此
// 判定 surface=off，压缩提醒 ARMED-SUPPRESSED、自动压缩链路失明。
//
// 修复口径：它们与 tool_permission / tool_toggle 同级，是常驻基础设施 ——
//  1. 恒进 allow（restrict 放行的集合），不受 cleanup 淘汰；
//  2. 显式 deny 也绕不过（deny 循环跳过）；
//  3. 不进清理候选（candidateCount 不含它们）；
//  4. config.contextTools=[] 可整体退回旧行为（逃生门）。
import { apply } from '../lib/index.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const CONTEXT_TOOLS = ['compress', 'decompress', 'search_context', 'acp_status']

const BASE_CONFIG = {
  enabled: true,
  coreTools: ['read', 'edit', 'todo_write', 'skill'],
  groups: {},
  defaultAllow: [],
  defaultDeny: [],
  turnScoped: true,
  gate: { enabled: false, limit: 3, showInUi: false },
  cleanup: { enabled: false },
  diagnostics: { enabled: false, path: 'diagnostics/tool-usage.jsonl' },
}

function makeHost() {
  const handlers = new Map()
  const known = new Set(['read', 'edit', 'todo_write', 'skill', ...CONTEXT_TOOLS])
  const allows = new Map()
  const agents = new Map()
  const provided = new Map()
  const warns = []

  const emit = (type, payload, next) => {
    for (const fn of handlers.get(type) ?? []) fn(payload, next)
  }

  const makeToolSet = (agentId) => ({
    restrict(filter) {
      const allow = [...(filter.allow ?? [])]
      const unknown = allow.filter((name) => !known.has(name))
      if (unknown.length > 0) throw new Error(`tools.restrict() names unknown global tools ${unknown.join(',')}`)
      allows.set(agentId, allow)
      emit('tools/change')
      return () => {}
    },
    schemas: () => [...known].map((name) => ({ name, description: `${name} tool` })),
    register: () => () => {},
  })

  const ctx = {
    logger: { warn: (message) => warns.push(String(message)), info: () => {}, debug: () => {} },
    on(type, fn) {
      const list = handlers.get(type) ?? []
      list.push(fn)
      handlers.set(type, list)
      return () => {}
    },
    effect: (fn) => fn(),
    provide(name, value) {
      provided.set(name, value)
      return () => {}
    },
    get(name) {
      return provided.get(name)
    },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    tools: {
      register(definition) {
        known.add(definition.name)
        return () => { known.delete(definition.name) }
      },
      schemas: () => [...known].map((name) => ({ name, description: `${name} tool` })),
      visible(agent) {
        const allow = new Set(allows.get(agent.id) ?? [])
        return new Map([...known].filter((name) => allow.has(name)).map((name) => [name, { name }]))
      },
      names(agent) {
        const allow = new Set(allows.get(agent.id) ?? [])
        const visible = new Map([...known].filter((name) => allow.has(name)).map((name) => [name, { name }]))
        return { known: new Set(known), restrictable: new Set(known), visible, registrations: visible }
      },
    },
  }

  const makeAgent = (id) => {
    const agent = { id, session: { log: [] }, ctx: { tools: makeToolSet(id) } }
    agents.set(id, agent)
    return agent
  }

  return { ctx, emit, known, allows, agents, makeAgent, warns, provided }
}

// ── T1：restrict 恒放行上下文工具，且 cleanup 不淘汰它们 ──────────────
{
  const host = makeHost()
  apply(host.ctx, {
    ...BASE_CONFIG,
    cleanup: { enabled: true, lookbackTurns: 1, dropThreshold: 0.5 },
  })
  const agent = host.makeAgent('a')
  host.emit('agent/created', { agent })
  const afterRestrict = new Set(host.allows.get('a') ?? [])
  for (const name of CONTEXT_TOOLS) {
    check(`T1 restrict 放行 ${name}`, afterRestrict.has(name))
  }

  // 第 1 轮：从未调用过任何上下文工具 —— cleanup 应淘汰普通闲置工具，但上下文工具不动。
  host.emit('agent/pre-step', { agent, turn: 1 }, () => Promise.resolve())
  const afterCleanup = new Set(host.allows.get('a') ?? [])
  for (const name of CONTEXT_TOOLS) {
    check(`T1 cleanup 后 ${name} 仍在场`, afterCleanup.has(name))
  }
  check(
    'T1 cleanup 把闲置普通工具淘汰了（对照：修复不该顺带废掉清理）',
    !afterCleanup.has('todo_write'),
    `allow=${JSON.stringify([...afterCleanup])}`,
  )
}

// ── T2：显式 deny 也绕不过常驻放行 ──────────────────────────────────
{
  const host = makeHost()
  apply(host.ctx, {
    ...BASE_CONFIG,
    defaultDeny: ['compress', 'decompress', 'search_context', 'acp_status'],
  })
  const agent = host.makeAgent('b')
  host.emit('agent/created', { agent })
  const allow = new Set(host.allows.get('b') ?? [])
  for (const name of CONTEXT_TOOLS) {
    check(`T2 deny=${name} 绕不过`, allow.has(name))
  }
}

// ── T3：候选池不含上下文工具（行为口径：cleanup 把它们当常驻，不打分） ──────
// 候选池本身不对外暴露，但它的唯一可观察后果就是 T1 已断言的「cleanup 淘汰普通
// 闲置工具、上下文工具纹丝不动」。这里补一个极端口径：dropThreshold=1（最激进）
// 时普通闲置工具也全被清掉（证明清理在动），上下文工具依旧在场（证明它们在候选池外）。
{
  const host = makeHost()
  apply(host.ctx, {
    ...BASE_CONFIG,
    cleanup: { enabled: true, lookbackTurns: 1, dropThreshold: 1 },
  })
  const agent = host.makeAgent('c')
  host.emit('agent/created', { agent })
  host.emit('agent/pre-step', { agent, turn: 1 }, () => Promise.resolve())
  const allow = new Set(host.allows.get('c') ?? [])
  check('T3 dropThreshold=1 普通闲置工具被清（清理确实在跑）', !allow.has('todo_write'))
  for (const name of CONTEXT_TOOLS) {
    check(`T3 dropThreshold=0 时 ${name} 依旧在场`, allow.has(name))
  }
}

// ── T4：contextTools=[] 整体退回旧行为（逃生门） ────────────────────
{
  const host = makeHost()
  apply(host.ctx, { ...BASE_CONFIG, contextTools: [] })
  const agent = host.makeAgent('d')
  host.emit('agent/created', { agent })
  const allow = new Set(host.allows.get('d') ?? [])
  for (const name of CONTEXT_TOOLS) {
    check(`T4 contextTools=[] 时 ${name} 回到普通工具口径（可隐藏）`, !allow.has(name))
  }
}

// ── T5：切换工具图不因 contextTools 报错（load-time 段渲染） ─────────
{
  const host = makeHost()
  apply(host.ctx, { ...BASE_CONFIG })
  const ok = host.warns.every((message) => !message.includes('tool graph'))
  check('T5 工具图段注册无告警', ok, `warns=${JSON.stringify(host.warns)}`)
}

const failed = results.filter((entry) => !entry.ok)
process.stdout.write(
  `context-tools: ${results.length - failed.length}/${results.length} 通过\n` +
    (failed.length > 0 ? `失败项:\n${failed.map((entry) => `  ✗ ${entry.name} ${entry.extra}`).join('\n')}\n` : ''),
)
process.exit(failed.length > 0 ? 1 : 0)
