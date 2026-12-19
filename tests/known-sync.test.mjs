// 阶段三 · known-sync 契约测试
//
// 锁定三个曾经真实存在的缺陷：
//  1. 会话中途接入的工具（MCP 一次接入几十个）被旧的 `restrict({allow})` 快照永久滤掉；
//  2. 43 次 `tools/change` 不能演变成 43 次全量重建（合并 + 签名去重两道闸）；
//  3. `restrict()` 自身引发的 `tools/change` 不能自激成环，也不能吞掉冲刷窗口里的真实事件。
//
// 口径：`toolToggleStats().knownSync.viewCalls` 只统计插件内部经 applyTo 调用的 view()，
// 测试自己读 `view()` 不计入 —— 否则「43 次事件 → 1 次重建」的证据会随校验方式漂移。
import { apply, SELF_TOOLS } from '../lib/index.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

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
  const known = new Set(['read', 'edit', 'todo_write', 'skill'])
  const allows = new Map()
  const rebuilds = new Map()
  const agents = new Map()
  const provided = new Map()
  const warns = []
  let restrictHook = null

  const emit = (type, payload) => {
    for (const fn of handlers.get(type) ?? []) fn(payload)
  }

  const makeToolSet = (agentId) => ({
    restrict(filter) {
      const allow = [...(filter.allow ?? [])]
      const unknown = allow.filter((name) => !known.has(name))
      if (unknown.length > 0) throw new Error(`tools.restrict() names unknown global tools ${unknown.join(',')}`)
      rebuilds.set(agentId, (rebuilds.get(agentId) ?? 0) + 1)
      allows.set(agentId, allow)
      // 宿主真实行为：restrict() 走 layers.effect → emit('tools/change')（零参数）
      emit('tools/change')
      if (typeof restrictHook === 'function') restrictHook(agentId)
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
        // 宿主 register() 会把名字放进 knownNames；插件自己注册 tool_permission/tool_toggle，
        // allow 里带着它们，假宿主若不登记就会被 restrict() 的「未知工具」校验打回。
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

  const stats = () => provided.get('toolToggleStats')?.knownSync?.() ?? {}

  return { ctx, emit, known, allows, rebuilds, agents, makeAgent, stats, warns, setRestrictHook: (fn) => { restrictHook = fn } }
}

// ── H1/H2/H3/H5：43 个工具批量接入（同一同步批） ──────────────────────
{
  const host = makeHost()
  // 用户/配置在工具出现之前就写了 `mcp_tool_*`：接入前 expandEntries 展开为空，
  // 接入后必须由 tools/change 冲刷重新展开 —— 否则这批工具永久不可见。
  apply(host.ctx, { ...BASE_CONFIG, defaultAllow: ['mcp_tool_*'] })
  host.emit('agent/created', { agent: host.makeAgent('a') })
  host.emit('agent/created', { agent: host.makeAgent('b') })
  await tick()
  const before = host.stats()
  const baselineAllow = [...(host.allows.get('a') ?? [])]

  const batch = Array.from({ length: 43 }, (_, index) => `mcp_tool_${index}`)
  for (const name of batch) {
    host.known.add(name)
    host.emit('tools/change') // 宿主零参数 emit
  }
  await tick()
  await tick()
  const after = host.stats()

  const allowA = host.allows.get('a') ?? []
  const missing = batch.filter((name) => !allowA.includes(name))
  check('H1 会话中途接入 43 个工具：一次冲刷后 compile().allow 含全部 43 个', missing.length === 0, `missing=${missing.slice(0, 3).join(',')}`)

  const visible = host.ctx.tools.visible(host.agents.get('a'))
  check('H2 接入后 visible(agent) 包含新工具（不再是旧 allow 快照滤掉）', batch.every((name) => visible.has(name)), `visible=${visible.size}`)

  const flushes = (after.flushes ?? 0) - (before.flushes ?? 0)
  const viewCalls = (after.viewCalls ?? 0) - (before.viewCalls ?? 0)
  check('H3 43 次 tools/change 不触发 43 次重建', (after.rebuilt ?? 0) - (before.rebuilt ?? 0) <= 2, `rebuilt=${(after.rebuilt ?? 0) - (before.rebuilt ?? 0)}`)
  check('H5 冲刷次数与事件数解耦：flushes ≤ 3 且 viewCalls = 2 × flushes', flushes <= 3 && viewCalls === flushes * 2, `events=${(after.changeEvents ?? 0) - (before.changeEvents ?? 0)} flushes=${flushes} viewCalls=${viewCalls}`)
  // H3b：这一轮里冲刷窗口内只发生了我们自己的 restrict() 回声 —— 补跑照常发生，
  // 但 realEventsDuringSync 必须是 0，否则「真实事件」这个口径就被自激污染了。
  const realDuringSync = (after.realEventsDuringSync ?? 0) - (before.realEventsDuringSync ?? 0)
  const replays = (after.dirtyReplays ?? 0) - (before.dirtyReplays ?? 0)
  check('H3b 纯自激场景：有补跑（dirtyReplays≥1）但窗口内真实事件为 0', replays >= 1 && realDuringSync === 0, `dirtyReplays=${replays} realEventsDuringSync=${realDuringSync}`)
  check('H1b 基线 allow 仍保留 core 4 个 + 自带开关工具', ['read', 'edit', 'todo_write', 'skill', 'tool_permission'].every((name) => baselineAllow.includes(name)), baselineAllow.join(','))
}

// ── H4：冲刷窗口里的真实事件不被吞（pendingDirty 补一轮） ────────────────
{
  const host = makeHost()
  apply(host.ctx, { ...BASE_CONFIG, defaultAllow: ['late_*', 'trigger_*'] })
  host.emit('agent/created', { agent: host.makeAgent('c') })
  await tick()

  // 在 restrict() 执行期间（syncing=true）接入一个新工具并 emit：
  // 这就是真实场景里「另一个插件恰好在我们重建 allow 时注册了工具」
  host.setRestrictHook(() => {
    host.setRestrictHook(null)
    host.known.add('late_arrival')
    host.emit('tools/change')
  })
  host.known.add('trigger_tool')
  host.emit('tools/change')
  await tick()
  await tick()
  await tick()

  const allow = host.allows.get('c') ?? []
  const caught = host.stats()
  check('H4b 窗口内的真实事件被记为 realEventsDuringSync（与自激回声可区分）', (caught.realEventsDuringSync ?? 0) >= 1 && (caught.dirtyReplays ?? 0) >= 1, `realEventsDuringSync=${caught.realEventsDuringSync} dirtyReplays=${caught.dirtyReplays}`)
  check('H4 冲刷窗口内到达的真实事件补一轮，新工具仍被注入（不静默吞掉）', allow.includes('late_arrival') && allow.includes('trigger_tool'), allow.filter((n) => n.startsWith('late') || n.startsWith('trigger')).join(','))
}

// ── H6：零参数 tools/change 不抛 ────────────────────────────────────────
{
  const host = makeHost()
  apply(host.ctx, { ...BASE_CONFIG, defaultAllow: ['no_args_*'] })
  host.emit('agent/created', { agent: host.makeAgent('d') })
  await tick()
  let threw = ''
  try {
    host.emit('tools/change')
    host.known.add('no_args_tool')
    host.emit('tools/change')
    await tick()
    await tick()
  } catch (error) {
    threw = String(error)
  }
  const allow = host.allows.get('d') ?? []
  check('H6 零参数 tools/change 不抛且照常冲刷', threw === '' && allow.includes('no_args_tool'), threw || `allow=${allow.length}`)
}

// ── H7：自身开关工具不进清理候选 / 不进死 schema 分母 ────────────────────
{
  check('H7 SELF_TOOLS 仍是两个内部开关工具', SELF_TOOLS.length === 2 && SELF_TOOLS.includes('tool_permission') && SELF_TOOLS.includes('tool_toggle'), SELF_TOOLS.join(','))
}


// ── H8：空 coreTools 的运行时自愈（宿主有 read/edit/skill/todo_write，但注册表尚未登记）──
{
  // 无显式 coreTools：编译器必须从宿主 restrictable 里认出四个基础工具并自动核心放行。
  // 回归真实会话失败：pickCore 曾把核心集塌缩成只剩 SELF_TOOLS，导致用户看到的四个工具根本无法开关。
  const host = makeHost()
  apply(host.ctx, { ...BASE_CONFIG, coreTools: [] })
  host.emit('agent/created', { agent: host.makeAgent('empty-core') })
  await tick()
  const allow = host.allows.get('empty-core') ?? []
  check('H8 空 coreTools 时四个基础工具仍自动进入核心 allow',
    ['read', 'edit', 'todo_write', 'skill'].every((name) => allow.includes(name)),
    `allow=${allow.join(',')}`)
  check('H8 不再告警「没有可自动放行的基础工具」',
    host.warns.every((message) => !message.includes('没有可自动放行的基础工具')),
    `warns=${JSON.stringify(host.warns)}`)
}

const failed = results.filter((item) => !item.ok)
for (const item of results) {
  if (item.ok) console.log(`PASS  ${item.name}${item.extra ? ` — ${item.extra}` : ''}`)
  else console.log(`FAIL  ${item.name} — ${item.extra}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
