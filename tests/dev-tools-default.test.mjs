// dev_* 开发工具默认常驻契约测试（v0.10.2）
//
// 病灶：新会话里 dev_* 从未被调用 → cleanup 普通打分把它们判成死 schema
// → forceDenied → 下一轮 allow 删除；模型误以为「dev 工具又挂了」。
// 修复：默认 defaultAllow + cleanup.protect 都含 dev_*（可显式 off/deny，也支持两项 [] 回退）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config, DEFAULT_DEV_TOOL_PATTERNS, DEFAULT_PERSISTENT_TOOL_PATTERNS } from '../lib/index.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok: Boolean(ok), extra })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const DEV_TOOLS = [
  'dev_plugin_status', 'dev_injected_list', 'dev_inject_plugin',
  'dev_uninject_plugin', 'dev_self_test',
]

function makeHost(extraKnown = []) {
  const handlers = new Map()
  const known = new Set(['read', 'edit', 'todo_write', 'skill', 'dsh_browser_open', ...DEV_TOOLS, ...extraKnown])
  const allows = new Map()
  const agents = new Map()
  const provided = new Map()
  const definitions = new Map()
  const warns = []
  const emit = (type, payload, next) => {
    for (const fn of handlers.get(type) ?? []) fn(payload, next)
  }
  const visibleMap = (agentId) => {
    const allow = new Set(allows.get(agentId) ?? [])
    return new Map([...known].filter((name) => allow.has(name)).map((name) => [name, { name }]))
  }
  const makeToolSet = (agentId) => ({
    restrict(filter) {
      const allow = [...(filter.allow ?? [])]
      const unknown = allow.filter((name) => !known.has(name))
      if (unknown.length > 0) throw new Error('tools.restrict() names unknown global tools ' + unknown.join(','))
      allows.set(agentId, allow)
      emit('tools/change')
      return () => {}
    },
    schemas: () => [...known].map((name) => ({ name, description: name + ' tool' })),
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
    get(name) { return provided.get(name) },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        known.add(definition.name)
        return () => { known.delete(definition.name) }
      },
      schemas: () => [...known].map((name) => ({ name, description: name + ' tool' })),
      visible(agent) { return visibleMap(agent.id) },
      names(agent) {
        const visible = visibleMap(agent.id)
        return { known: new Set(known), restrictable: new Set(known), visible, registrations: visible }
      },
    },
  }
  const makeAgent = (id) => {
    const agent = { id, session: { log: [] }, ctx: { tools: makeToolSet(id) } }
    agents.set(id, agent)
    return agent
  }
  return { ctx, emit, known, allows, agents, makeAgent, warns, provided, definitions }
}

const base = (overrides = {}) => ({
  enabled: true,
  coreTools: ['read', 'edit', 'todo_write', 'skill'],
  groups: {},
  defaultDeny: [],
  turnScoped: true,
  gate: { enabled: false, limit: 3, showInUi: false },
  cleanup: { enabled: true, lookbackTurns: 1, dropThreshold: 1 },
  diagnostics: { enabled: false, path: 'diagnostics/tool-usage.jsonl' },
  ...overrides,
})
const allowed = (host, id) => new Set(host.allows.get(id) ?? [])
const listOf = async (host, agent) => {
  const tool = host.definitions.get('tool_permission')
  if (!tool?.execute) throw new Error('tool_permission was not registered')
  return tool.execute({ action: 'list' }, { agent: { id: agent.id, ctx: host.ctx } })
}

// D0：schema 默认值；只显式改 cleanup.enabled 时也不能丢掉 protect 默认。
{
  const full = Config({})
  const partial = Config({ cleanup: { enabled: true } })
  check('D0a DEFAULT_DEV_TOOL_PATTERNS = [dev_*]', DEFAULT_DEV_TOOL_PATTERNS.length === 1 && DEFAULT_DEV_TOOL_PATTERNS[0] === 'dev_*')
  check('D0b Config({}) 默认 defaultAllow=[dev_*, nebula]', JSON.stringify(full.defaultAllow) === JSON.stringify(['dev_*', ...DEFAULT_PERSISTENT_TOOL_PATTERNS]), JSON.stringify(full.defaultAllow))
  check('D0c Config({}) 默认 cleanup.protect=[dev_*, nebula]', JSON.stringify(full.cleanup?.protect) === JSON.stringify(['dev_*', ...DEFAULT_PERSISTENT_TOOL_PATTERNS]), JSON.stringify(full.cleanup?.protect))
  check('D0d 部分 cleanup 仍填 protect 默认', JSON.stringify(partial.cleanup?.protect) === JSON.stringify(['dev_*', ...DEFAULT_PERSISTENT_TOOL_PATTERNS]), JSON.stringify(partial.cleanup?.protect))
}

// D1：raw config 缺字段（直接 apply 的旧调用形态）→ dev_* 初始放行；零调用清理后仍在。
{
  const host = makeHost()
  apply(host.ctx, base())
  const agent = host.makeAgent('d1')
  host.emit('agent/created', { agent })
  for (const name of DEV_TOOLS) check('D1 初始放行 ' + name, allowed(host, 'd1').has(name))
  check('D1 普通工具仍按需隐藏', !allowed(host, 'd1').has('dsh_browser_open'))
  host.emit('agent/pre-step', { agent, turn: 1 }, () => Promise.resolve())
  const after = allowed(host, 'd1')
  for (const name of DEV_TOOLS) check('D1 清理后仍在场 ' + name, after.has(name))
  check('D1 对照：闲置 todo_write 被清理（清理确实在跑）', !after.has('todo_write'), JSON.stringify([...after]))
  const listing = await listOf(host, agent)
  check('D1 released 不含任何 dev_*', !(listing.released ?? []).some((name) => name.startsWith('dev_')), JSON.stringify(listing.released))
  check('D1 hidden 不含已注册 dev_*', !DEV_TOOLS.some((name) => (listing.hidden ?? []).includes(name)), JSON.stringify(listing.hidden))
  check('D1 list.policy.allow 报默认 [dev_*]', JSON.stringify(listing.policy?.allow) === JSON.stringify(['dev_*']), JSON.stringify(listing.policy))
}

// D2：之后动态注册的 dev_* → tools/change 微任务后自动进入 allow，不用手动 on。
{
  const host = makeHost()
  apply(host.ctx, base())
  const agent = host.makeAgent('d2')
  host.emit('agent/created', { agent })
  check('D2 新工具注册前不在 allow', !allowed(host, 'd2').has('dev_late_tool'))
  host.known.add('dev_late_tool')
  host.emit('tools/change')
  await tick()
  check('D2 tools/change 后自动放行 dev_late_tool', allowed(host, 'd2').has('dev_late_tool'), JSON.stringify([...allowed(host, 'd2')]))
  host.known.add('dev_late_tool_2')
  host.emit('tools/change')
  await tick()
  host.emit('agent/pre-step', { agent, turn: 1 }, () => Promise.resolve())
  check('D2 新 dev 工具零调用也不被清理', allowed(host, 'd2').has('dev_late_tool') && allowed(host, 'd2').has('dev_late_tool_2'))
}

// D3：仍可显式开关；defaultDeny / tool_permission off 优先于默认允许，reset 回到默认常驻。
{
  const host = makeHost()
  apply(host.ctx, base({ defaultDeny: ['dev_inject_plugin'] }))
  const agent = host.makeAgent('d3')
  host.emit('agent/created', { agent })
  check('D3 defaultDeny 仍能隐藏 dev_inject_plugin', !allowed(host, 'd3').has('dev_inject_plugin'))
  check('D3 defaultDeny 不误伤其他 dev_*', allowed(host, 'd3').has('dev_self_test'))
  const perm = host.definitions.get('tool_permission')
  await perm.execute({ action: 'off', names: ['dev_self_test'] }, { agent: { id: 'd3', ctx: host.ctx } })
  check('D3 显式 off 后立刻隐藏', !allowed(host, 'd3').has('dev_self_test'))
  check('D3 off 只影响目标 dev 工具', allowed(host, 'd3').has('dev_plugin_status'))
  await perm.execute({ action: 'reset' }, { agent: { id: 'd3', ctx: host.ctx } })
  check('D3 reset 后恢复默认 dev_* 放行', allowed(host, 'd3').has('dev_self_test') && allowed(host, 'd3').has('dev_plugin_status'))
  check('D3 reset 不覆盖 defaultDeny', !allowed(host, 'd3').has('dev_inject_plugin'))
}

// D4：逃生门 —— 同时显式 defaultAllow:[] + cleanup.protect:[] → 回到旧的可清理行为。
{
  const host = makeHost()
  apply(host.ctx, base({ defaultAllow: [], cleanup: { enabled: true, lookbackTurns: 1, dropThreshold: 1, protect: [] } }))
  const agent = host.makeAgent('d4')
  host.emit('agent/created', { agent })
  check('D4 显式 opt-out 后初始不放行 dev_*', !allowed(host, 'd4').has('dev_plugin_status'))
  host.emit('agent/pre-step', { agent, turn: 1 }, () => Promise.resolve())
  const listing = await listOf(host, agent)
  check('D4 opt-out 后 dev_* 回到普通可清理口径', DEV_TOOLS.every((name) => (listing.released ?? []).includes(name)), JSON.stringify(listing.released))
}

// D5：pinned 还须挡住 source-prior 自动判死（不只挡普通打分）。
{
  const dir = mkdtempSync(join(tmpdir(), 'dev-default-pin-'))
  try {
    const priorsPath = join(dir, 'priors.json')
    writeFileSync(priorsPath, JSON.stringify({ priors: { 'mcp__dead__': 0.01 } }), 'utf8')
    const run = async (protect) => {
      const host = makeHost()
      apply(host.ctx, base({
        defaultAllow: [],
        cleanup: { enabled: true, lookbackTurns: 1, dropThreshold: 1, protect, sourcePrior: { enabled: true, path: priorsPath, threshold: 0.05, maxAgeDays: 30 } },
      }))
      const agent = host.makeAgent('d5-' + protect.length)
      host.emit('agent/created', { agent })
      host.known.add('mcp__dead__search')
      host.emit('tools/change')
      await tick()
      host.emit('agent/pre-step', { agent, turn: 1 }, () => Promise.resolve())
      return (await listOf(host, agent)).released ?? []
    }
    const without = await run([])
    const pinned = await run(['mcp__dead__*'])
    check('D5 对照：低先验新工具未 pin 时被 source-prior 判死', without.includes('mcp__dead__search'), JSON.stringify(without))
    check('D5 pin 的工具不被 source-prior 判死', !pinned.includes('mcp__dead__search'), JSON.stringify(pinned))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const failed = results.filter((entry) => !entry.ok)
process.stdout.write(
  'dev-tools-default: ' + (results.length - failed.length) + '/' + results.length + ' 通过\n' +
    (failed.length > 0 ? '失败项:\n' + failed.map((entry) => '  ✗ ' + entry.name + ' ' + entry.extra).join('\n') + '\n' : ''),
)
process.exit(failed.length > 0 ? 1 : 0)
