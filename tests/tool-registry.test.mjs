/**
 * 动态注册表 / 兼容层 / shell 调用回归测试。
 *
 * 覆盖 m00004 验收：动态注册与注销、注册表顺序稳定性、旧工具兼容路径、
 * shell 工具调用（权限校验、参数拼装、执行器绑定）。用 node:test 运行，
 * 同时并入 `npm test` 链路。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, registerTool, ensureTool, registry } from '../lib/index.js'
import { ToolRegistry, ToolRegistryError } from '../lib/tool-registry.js'

// ── 假宿主：捕获每个 agent 的 restrict 调用，暴露 names/visible/schemas/register ──
function makeHost(toolNames, opts = {}) {
  const handlers = new Map()
  const restrictCalls = new Map() // agentId -> allow[]
  const registered = []
  const provided = new Map()
  const known = new Set(toolNames)
  const restrictable = new Set(opts.restrictable ?? toolNames)
  const agents = new Map()

  const makeAgent = (id) => {
    const allowLog = []
    restrictCalls.set(id, allowLog)
    const agent = {
      id,
      ctx: {
        tools: {
          restrict: (filter) => {
            allowLog.push([...filter.allow].sort())
            return () => {}
          },
          schemas: () => [],
        },
      },
    }
    agents.set(id, agent)
    return agent
  }

  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    tools: {
      restrict: () => () => {},
      names: (agent) => ({ known, restrictable }),
      visible: (agent) => {
        const m = new Map()
        for (const n of known) m.set(n, { name: n })
        return m
      },
      schemas: () => [],
      register: (def) => {
        registered.push(def)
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
    provide: (name, value) => {
      provided.set(name, value)
      return () => {}
    },
    get: (name) => provided.get(name),
    effect: (fn) => fn(),
  }

  apply(ctx, {
    enabled: true,
    coreTools: opts.coreTools ?? ['read', 'edit', 'todo_write', 'skill'],
    groups: {},
  })

  return {
    ctx,
    agents,
    makeAgent,
    restrictCalls,
    registered,
    fire: (event, payload) => {
      for (const listener of handlers.get(event) ?? []) listener(payload)
    },
    getTool: (name) => registered.find((d) => d.name === name),
  }
}

// ── 1. 动态注册与注销 ────────────────────────────────────────────
test('注册表：注册/查询/枚举/注销，未注册查询返回空', () => {
  const r = new ToolRegistry()
  const dispose = r.register({ name: 'ops_new', trait: { core: true, roles: ['core'] } })
  assert.equal(r.has('ops_new'), true)
  assert.equal(r.get('ops_new')?.explicit, true)
  assert.deepEqual(r.names(), ['ops_new'])
  assert.equal(r.size, 1)
  assert.equal(r.get('nope'), undefined)
  assert.equal(r.has('nope'), false)
  dispose()
  assert.equal(r.has('ops_new'), false)
  assert.equal(r.size, 0)
})

test('注册表：重复注册明确报错（strict），非严格模式降级不抛错', () => {
  const r = new ToolRegistry()
  r.register({ name: 'dup' })
  assert.throws(() => r.register({ name: 'dup' }), ToolRegistryError)
  const dispose = r.register({ name: 'dup', strict: false })
  assert.equal(typeof dispose, 'function')
  assert.equal(r.size, 1) // 未静默新增，顺序不变
})

test('注册表：缺名注册明确报错', () => {
  const r = new ToolRegistry()
  assert.throws(() => r.register({ name: '' }), ToolRegistryError)
})

// ── 2. 注册表顺序稳定性 ───────────────────────────────────────────
test('注册表：枚举顺序 = 注册顺序，ensure 不改变已有顺序', () => {
  const r = new ToolRegistry()
  r.register({ name: 'a' })
  r.register({ name: 'b' })
  r.register({ name: 'c' })
  assert.deepEqual(r.names(), ['a', 'b', 'c'])
  r.ensure('d')
  assert.deepEqual(r.names(), ['a', 'b', 'c', 'd'])
  r.ensure('a') // 已存在：不重排、不新增
  assert.deepEqual(r.names(), ['a', 'b', 'c', 'd'])
  assert.equal(r.size, 4)
})

test('注册表：autopicks 按优先级 + 注册顺序，且排除基础设施与噪声', () => {
  const r = new ToolRegistry()
  // 内置元数据由 mergeToolTrait 提供：read(1) < edit(2) < ops_bash(7)
  r.ensure('read')
  r.ensure('edit')
  r.ensure('pwsh')
  r.ensure('ops_bash')
  r.ensure('weather') // autopick-exclude
  const restrictable = new Set(['read', 'edit', 'ops_bash', 'weather', 'acp_status', 'pwsh'])
  const picked = r.autopicks(restrictable, 4)
  assert.deepEqual(picked, ['read', 'edit', 'pwsh', 'ops_bash'])
})

// ── 3. 旧工具兼容路径 ────────────────────────────────────────────
test('兼容层：旧插件未 registerTool，knownOf 仍惰性登记进注册表', () => {
  const host = makeHost(['read', 'edit', 'ops_legacy_tool'])
  const agent = host.makeAgent('legacy-1')
  host.fire('agent/created', { agent })
  // knownOf 在 agent/created 与 tools/change 时被调用，旧工具被 ensure 进注册表
  assert.equal(registry.has('ops_legacy_tool'), true)
  assert.equal(registry.get('ops_legacy_tool')?.legacy, true)
})

test('兼容层：registerTool 注册的新工具无需改主程序即可被 allow', () => {
  const host = makeHost(['read', 'edit', 'plugin_new_tool'], { coreTools: [] })
  // 插件侧注册（模拟新插件），主程序未改
  registerTool({ name: 'plugin_new_tool', trait: { core: true, roles: ['core'] } })
  const agent = host.makeAgent('new-1')
  host.fire('agent/created', { agent })
  // 新工具进入注册表且被登记为核心候选，compile 应把它放进 allow
  assert.equal(registry.get('plugin_new_tool')?.explicit, true)
  const lastAllow = host.restrictCalls.get('new-1').at(-1)
  assert.ok(lastAllow.includes('plugin_new_tool'), 'allow 应包含注册的新工具')
})

// ── 4. shell 工具调用：权限 / 参数拼装 / 执行器绑定 ───────────────
test('shell 权限：tool_permission 要求 agent 上下文，缺失时明确抛错', async () => {
  const host = makeHost(['read', 'edit', 'ops_bash'])
  const tool = host.getTool('tool_permission')
  assert.ok(tool, 'tool_permission 应被注册')
  await assert.rejects(() => tool.execute({ action: 'list' }, {}), /agent-scoped context/)
})

test('shell 参数拼装：字符串 names 不被按字符展开，精确名可开', async () => {
  const host = makeHost(['read', 'edit', 'ops_bash', 'pwsh', 'bash'])
  const agent = host.makeAgent('shell-1')
  host.fire('agent/created', { agent })
  const tool = host.getTool('tool_permission')
  await tool.execute({ action: 'on', names: 'ops_bash' }, { agent: { id: 'shell-1' } })
  const lastAllow = host.restrictCalls.get('shell-1').at(-1)
  assert.ok(lastAllow.includes('ops_bash'), '应打开 ops_bash')
  for (const bad of ['s', 'h', 'e', 'l']) assert.ok(!lastAllow.includes(bad), '不得按字符展开')
})

test('shell 参数拼装：数组与逗号字符串等价，通配前缀可用', async () => {
  const host = makeHost(['read', 'edit', 'ops_bash', 'ops_grep'])
  const agent = host.makeAgent('shell-2')
  host.fire('agent/created', { agent })
  const tool = host.getTool('tool_permission')
  await tool.execute({ action: 'on', names: ['ops_bash', 'ops_grep'] }, { agent: { id: 'shell-2' } })
  const allowArr = host.restrictCalls.get('shell-2').at(-1)
  assert.ok(allowArr.includes('ops_bash') && allowArr.includes('ops_grep'))
  // 逗号字符串
  await tool.execute({ action: 'off', names: 'ops_bash,ops_grep' }, { agent: { id: 'shell-2' } })
  const allowStr = host.restrictCalls.get('shell-2').at(-1)
  assert.ok(!allowStr.includes('ops_bash') && !allowStr.includes('ops_grep'))
})

test('shell 执行器绑定：两个 agent 的 allow 互不串扰', async () => {
  const host = makeHost(['read', 'edit', 'ops_bash'])
  const a1 = host.makeAgent('exec-1')
  const a2 = host.makeAgent('exec-2')
  host.fire('agent/created', { agent: a1 })
  host.fire('agent/created', { agent: a2 })
  const tool = host.getTool('tool_permission')
  await tool.execute({ action: 'on', names: ['ops_bash'] }, { agent: { id: 'exec-1' } })
  const allow1 = host.restrictCalls.get('exec-1').at(-1)
  const allow2 = host.restrictCalls.get('exec-2').at(-1)
  assert.ok(allow1.includes('ops_bash'), 'exec-1 应打开 ops_bash')
  assert.ok(!allow2.includes('ops_bash'), 'exec-2 不受 exec-1 影响')
})

test('shell 执行器绑定：同一工具可被两个 agent 各自独立开启', async () => {
  const host = makeHost(['read', 'edit', 'ops_bash'])
  const a1 = host.makeAgent('exec-3')
  const a2 = host.makeAgent('exec-4')
  host.fire('agent/created', { agent: a1 })
  host.fire('agent/created', { agent: a2 })
  const tool = host.getTool('tool_permission')
  await tool.execute({ action: 'on', names: ['ops_bash'] }, { agent: { id: 'exec-3' } })
  await tool.execute({ action: 'on', names: ['ops_bash'] }, { agent: { id: 'exec-4' } })
  assert.ok(host.restrictCalls.get('exec-3').at(-1).includes('ops_bash'))
  assert.ok(host.restrictCalls.get('exec-4').at(-1).includes('ops_bash'))
})

// ── 5. 兼容层 API 直用 ────────────────────────────────────────────
test('ensureTool 幂等登记，未注册工具可查询', () => {
  const e1 = ensureTool('ops_ensure_probe')
  const e2 = ensureTool('ops_ensure_probe')
  assert.equal(e1, e2)
  assert.equal(registry.get('ops_ensure_probe')?.legacy, true)
})
