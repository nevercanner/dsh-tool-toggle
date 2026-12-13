// 阶段二：每轮强制清理的验收测试（纯函数 + 装配后行为）
//
// 断言口径全部来自任务书：
//  - 相关性判定是纯函数，同输入同输出
//  - 保护规则：core / pinned / explicit / 未回 tool_call / 同链后续调用
//  - 面板同步：tool_permission list 的 released 必须等于实际被扣掉的集合
//  - fail-open：清理抛错只 warn，保持原集合，回合照常结束
//  - 轮次对齐：清理看到的 turn 与 endTurnScope 的 turn 同源
import { apply } from '../lib/index.js'
import { planCleanup } from '../lib/cleanup.js'
import { estimateTokens } from '../lib/tokenize.js'
import { CALLED_NAMES, FIXTURE_TOOLS } from './fixtures.mjs'

/** 与插件默认 coreTools 同口径的 4 个最高频工具（v0.3 起默认收紧，旧默认 12 个） */
const FIXTURE_CORE = ['read', 'edit', 'todo_write', 'skill']

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

const CORE = ['read', 'write', 'edit', 'ops_bash', 'todo_write']

// ── 候选工具：3 个核心之外 + 2 个死工具 + 1 个在用工具 ───────────────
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
    // callId 必须在 call 与 result 上取同一个值。早先两处各取一次 `seq++` 之后的编号，
    // 于是 call 拿到 `X-1`、result 拿到 `X-2` —— 永远配不上对，每个调用都被当成「未回」。
    // 后果：装配级断言全部建立在「所有工具都在飞」的假前提上（pending 全命中 → 永不清理），
    // 「未回调用」这条保护规则从来没被真正验证过；修好以后 34 条原断言仍全绿。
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
  const failNow = { agents: false }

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
            return CATALOG
          },
          // 0.3.0：view() 被 names()/visible() 取代；known/restrictable 语义保持不变
          names: () => ({
            known: new Set(CATALOG.map((t) => t.name)),
            // X2：允许把 restrictable 收窄/清空，验证 SELF_TOOLS 豁免不被滤除逻辑覆盖
            restrictable: options.restrictableNames ?? new Set(CATALOG.map((t) => t.name)),
          }),
          visible: () => new Map(),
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
    agents: {
      get: (id) => {
        // fail-open 注入点：测试在 agent/created 之后把 failNow.agents 打开，
        // 让清理逻辑取 agent 时抛错，验证「只 warn、不改集合、回合照常结束」
        if (failNow.agents) throw new Error('boom-agents')
        return agents.get(id)
      },
    },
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
    // 默认 false（与生产默认 true 相反）：S1 要两种都跑，靠 options.gate 显式指定
    gate: options.gate ?? { enabled: false, limit: 5, showInUi: false },
    cleanup: options.cleanup ?? { enabled: true, lookbackTurns: 5, dropThreshold: 0.35, protect: [] },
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

  return { ctx, config, handlers, warns, infos, allows, ensureAgent, emit, failNow }
}

// ── A. 纯函数 ────────────────────────────────────────────────────────
{
  const base = {
    candidates: CATALOG.map((tool) => ({ ...tool })),
    core: CORE,
    pinned: [],
    explicit: [],
    pending: [],
    chain: [],
    turn: 3,
    lookbackTurns: 5,
    dropThreshold: 0.35,
    usage: { ops_bash: { lastUsedTurn: 3, count: 4 } },
    query: '帮我看一下这个文件',
  }
  const first = planCleanup(base)
  const second = planCleanup(base)
  check('A1 纯函数确定性：同输入两次结果完全一致', JSON.stringify(first) === JSON.stringify(second))

  const reasonOf = (result, name) => result.decisions.find((d) => d.name === name)?.reason
  check('A2 protectCore:true 时 core 短路保护',
    reasonOf(planCleanup({ ...base, protectCore: true }), 'edit') === 'core')
  // 默认 protectCore:false：没在用的 core 照样清（否则死 schema 结构性超标）
  const droppedCore = CORE.filter((name) => planCleanup(base).drop.includes(name))
  // 「被清」的判据必须是**本轮无调用且无词面命中**：base.usage 只有 ops_bash，
  // query「帮我看一下这个文件」里的「文件」让 read/write 拿到词面分，
  // 所以被清的是 edit 这类既没调用、词面也没落的 core。
  check('A2b 默认配置下没在用的 core 会被清（判据：本轮无调用且无词面命中）',
    droppedCore.length > 0,
    `被清的 core=${droppedCore.join(',') || '无'}（本轮在用 ops_bash 保留，read/write 有词面分也保留）`)
  check('A3 无调用 + 无相关 → stale 卸掉', first.drop.includes('workflow'), first.drop.join(','))
  check('A4 本轮在用（turn 3 调过）→ 保留', !first.drop.includes('ops_bash'))

  const pinned = planCleanup({ ...base, pinned: ['workflow'] })
  check('A5 显式 pin 不移除', !pinned.drop.includes('workflow') && reasonOf(pinned, 'workflow') === 'pinned')

  const explicit = planCleanup({ ...base, explicit: ['workflow'] })
  check('A6 模型点名要用不移除', !explicit.drop.includes('workflow') && reasonOf(explicit, 'workflow') === 'explicit')

  const inflight = planCleanup({ ...base, pending: ['workflow'] })
  check('A7 tool_call 已发结果未回 → inflight 保留', !inflight.drop.includes('workflow') && reasonOf(inflight, 'workflow') === 'inflight')

  const chain = planCleanup({ ...base, chain: ['workflow'] })
  check('A8 同一工具链的后续调用不被拆断', !chain.drop.includes('workflow') && reasonOf(chain, 'workflow') === 'chain')

  const relevant = planCleanup({ ...base, query: '用 dsh_browser_open 打开这个页面' })
  check('A9 query 词面命中 → relevant 保留', !relevant.drop.includes('dsh_browser_open'))
  check('A10 未命中的死工具照卸', relevant.drop.includes('workflow'))

  const decayed = planCleanup({ ...base, turn: 20, usage: { workflow: { lastUsedTurn: 2, count: 3 } } })
  check('A11 时间衰减：超出窗口的旧调用归零 → 卸掉', decayed.drop.includes('workflow'))
}

// ── B. 装配后行为 ───────────────────────────────────────────────────
{
  const host = makeHost({
    log: [...logOf([{ turn: 1, name: 'ops_bash' }, { turn: 1, name: 'edit' }, { turn: 2, name: 'ops_bash' }])],
  })
  host.ensureAgent('a1')
  await host.emit('agent/created', { agent: host.ensureAgent('a1') })

  const afterCreate = (host.allows.get('a1') ?? []).filter((n) => n !== 'tool_permission' && n !== 'tool_toggle')
  check('B1 新建 agent 立刻收窄到 core（+ 插件自身开关工具）', afterCreate.length === CORE.length && CORE.every((n) => afterCreate.includes(n)), afterCreate.join(','))

  const payload = { agent: host.ensureAgent('a1'), turn: 3, step: 1, messages: [], signal: undefined, modelSelection: undefined }
  await host.emit('agent/pre-step', payload)

  const afterCleanup = host.allows.get('a1') ?? []
  check('B2 死工具被强制卸载（不在 allow 里）', !afterCleanup.includes('pwsh') && !afterCleanup.includes('workflow'), afterCleanup.join(','))
  check('B3 用过的工具保留在 allow 里', afterCleanup.includes('ops_bash') || afterCleanup.includes('edit'))
  check('B4 清理只记一条 info 日志（每轮一次）', host.infos.filter((m) => m.includes('cleanup turn=3')).length === 1, host.infos.join(' | '))

  // 面板同步：list 里的 released 必须等于实际扣掉的集合
  const listed = await host.ctx.__tool.execute({ action: 'list' }, { agent: host.ensureAgent('a1') })
  const released = listed.released ?? []
  check('B5 面板数据与实际卸载一致', Array.isArray(released) && released.includes('pwsh') && !afterCleanup.includes('pwsh'), JSON.stringify(listed.released))

  // 同一轮第二个 step 不重复清理
  await host.emit('agent/pre-step', { ...payload, step: 2 })
  check('B6 同一轮多 step 只清理一次', host.infos.filter((m) => m.includes('cleanup turn=3')).length === 1)

  // 显式 on 能把被强制卸载的工具拿回来
  await host.ctx.__tool.execute({ action: 'on', names: ['pwsh'] }, { agent: host.ensureAgent('a1') })
  const afterOn = host.allows.get('a1') ?? []
  check('B7 显式开启可覆盖强制卸载', afterOn.includes('pwsh'), afterOn.join(','))
}

// ── C. 轮次对齐：pre-step 的 turn 与 turn-stopping 的递增一致 ────────
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]) })
  const agent = host.ensureAgent('a2')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 1, step: 1 })
  await host.emit('agent/turn-stopping', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1 })
  const infos = host.infos.filter((m) => m.includes('cleanup turn='))
  check('C1 清理按宿主 turn 计（1 → 2 各一次）', infos.length === 2 && infos[0].includes('turn=1') && infos[1].includes('turn=2'), infos.join(' | '))
}

// ── C2. 宿主没给 payload.turn 时，清理与 expiry 两个消费者必须落在同一个 turn ──
//
// 这就是 resolveTurn 抽取要防的错位：两处各写一遍 `hostTurn > 0 ? hostTurn : state.turns + 1`，
// 改一处忘另一处，就会出现「清理按 turn 6 算、expiry 按 turn 5 算」—— 两边都不报错，
// 只是判定年龄差 1，日志看起来完全正常。这里让两者在同一轮各打一条带 turn 的日志来对齐。
{
  // 注意 seq：宿主自己的编号从 1 起，夹具的 logOf 从 0 起。expiry 的增量游标初值是 0
  // （`seq <= cursor` 才跳过），所以这里显式给一个 seq≥1 的未回调用，避免测到夹具的
  // 「第 0 条事件」边界上 —— 那条边界是宿主编号约定问题，不是本断言要证明的东西。
  const log = logOf([{ turn: 1, name: 'ops_bash' }]) // seq 0,1
  log.push({ type: 'tool/call', seq: 5, data: { turn: 1, step: 1, callId: 'c2', name: 'edit', arguments: '{}' } })
  const host = makeHost({
    log,
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0, protect: [] },
  })
  const agent = host.ensureAgent('c2g')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent }) // 无 turn：resolveTurn 走 state.turns + 1
  await host.emit('agent/turn-stopping', { agent })
  await host.emit('agent/pre-step', { agent })
  await host.emit('agent/turn-stopping', { agent })
  await host.emit('agent/pre-step', { agent })
  const cleanupTurns = host.infos.filter((m) => m.includes('cleanup turn=')).map((m) => Number(/turn=(\d+)/.exec(m)?.[1]))
  const expiryTurns = host.infos.filter((m) => m.includes('expiry turn=')).map((m) => Number(/turn=(\d+)/.exec(m)?.[1]))
  check('C2 宿主缺 turn 时清理与 expiry 同源（都为 1,2,3）',
    cleanupTurns.join(',') === '1,2,3' && expiryTurns.join(',') === '3',
    `cleanup=${cleanupTurns.join(',')} expiry=${expiryTurns.join(',')} | ${host.infos.join(' | ')}`)
}

// ── D. fail-open ────────────────────────────────────────────────────
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]) })
  const agent = host.ensureAgent('a3')
  await host.emit('agent/created', { agent })
  host.failNow.agents = true
  const before = [...(host.allows.get('a3') ?? [])]
  let threw = false
  try {
    await host.emit('agent/pre-step', { agent, turn: 2, step: 1 })
  } catch {
    threw = true
  }
  const after = host.allows.get('a3') ?? []
  check('D1 清理异常不冒泡（回合照常结束）', threw === false)
  check('D2 异常时集合保持不变', JSON.stringify(before) === JSON.stringify(after), `${before.join(',')} vs ${after.join(',')}`)
  check('D3 异常时记一条 cleanup failed warn',
    host.warns.some((m) => m.includes('cleanup failed, keeping tool set unchanged')),
    host.warns.join(' | '))
}

// ── D'. 拿不到描述也照常清理（不因为 schemas 抖动就放弃整轮） ──────────
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]), schemasThrows: true })
  const agent = host.ensureAgent('a5')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1 })
  const allow = host.allows.get('a5') ?? []
  check("D4 描述取不到时仍按「只有名字」打分", !allow.includes('workflow') && allow.includes('ops_bash'), allow.join(','))
  check('D5 描述取不到不产生 cleanup failed', !host.warns.some((m) => m.includes('cleanup failed')))
  check('D5b 描述取不到的降级要留 warn（不静默变激进）',
    host.warns.some((m) => m.includes('schemas() failed in cleanup, falling back to name-only matching')),
    host.warns.join(' | '))
}

// ── E. 关闭清理 = 旧行为 ────────────────────────────────────────────
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]), cleanup: { enabled: false, lookbackTurns: 5, dropThreshold: 0.35, protect: [] } })
  const agent = host.ensureAgent('a4')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1 })
  const listeners = host.handlers.get('agent/pre-step') ?? []
  check('E1 cleanup 关闭时不注册 pre-step 监听', listeners.length === 0, String(listeners.length))
  const e2allow = (host.allows.get('a4') ?? []).filter((n) => n !== 'tool_permission' && n !== 'tool_toggle')
  check('E2 cleanup 关闭时 allow 仍是 core', e2allow.length === CORE.length && CORE.every((n) => e2allow.includes(n)), e2allow.join(','))
}

// ── F. fixture 硬指标：开启但从未调用的死 schema 占比 ≤5% ─────────────
//
// 与阶段一共用同一份 fixture（tests/fixtures.mjs）：20 工具 / 5 轮 / 12 个从没被调用。
// 口径：分母 = 清理后仍会进请求的工具定义 token 总和，分子 = 其中从没被调用过的部分。
// 两种读法都印出来，不藏数：
//   口径 A = 只算插件自己开的（非 core）工具 —— 清理的最直接产物
//   口径 B = 含「开着但没被调用的 core」 —— core 是配置定死的基础工具，默认豁免清理
{
  // 与插件默认值一致：coreTools 4 个 + protectCore:false + coreGrace:0.5
  const CORE_F = FIXTURE_CORE
  const tokensOf = (name) => {
    const tool = FIXTURE_TOOLS.find((t) => t.name === name)
    if (!tool) return 0
    return estimateTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  }

  /** protectCore 传 undefined = 用插件默认值（false），这是硬指标的验收姿态 */
  const runFixture = async (protectCore, coreList = CORE_F) => {
    const cleanup = { enabled: true, lookbackTurns: 5, dropThreshold: 0.3, protect: [] }
    if (protectCore !== undefined) cleanup.protectCore = protectCore
    const host = makeHost({
      log: logOf(CALLED_NAMES.flatMap((name, index) => [{ turn: Math.min(5, index + 1), name }])),
      cleanup,
      coreTools: coreList,
    })
    const agent = host.ensureAgent('f1')
    const fixtureNames = new Set(FIXTURE_TOOLS.map((t) => t.name))
    agent.ctx.tools.schemas = () => FIXTURE_TOOLS
    agent.ctx.tools.names = () => ({ known: fixtureNames, restrictable: fixtureNames })
    host.ctx.tools.schemas = () => FIXTURE_TOOLS
    host.ctx.tools.names = () => ({ known: fixtureNames, restrictable: fixtureNames })
    await host.emit('agent/created', { agent: host.ensureAgent('f1') })
    for (let turn = 1; turn <= 5; turn += 1) {
      await host.emit('agent/pre-step', { agent: host.ensureAgent('f1'), turn, step: 1, query: '' })
      await host.emit('agent/turn-stopping', { agent: host.ensureAgent('f1') })
    }
    await host.emit('agent/pre-step', { agent: host.ensureAgent('f1'), turn: 6, step: 1 })
    return host.allows.get('f1') ?? []
  }

  const OWN_TOOLS = new Set(['tool_permission', 'tool_toggle'])
  const stat = (allow) => {
    const real = allow.filter((name) => !OWN_TOOLS.has(name))
    const dead = real.filter((name) => !CALLED_NAMES.includes(name))
    const total = real.reduce((sum, name) => sum + tokensOf(name), 0)
    const deadTokens = dead.reduce((sum, name) => sum + tokensOf(name), 0)
    return { real, dead, total, deadTokens, ratio: total === 0 ? 0 : deadTokens / total }
  }

  // 默认配置（protectCore 不传 → false）
  const enabled = await runFixture(undefined)
  const main = stat(enabled)
  const deadNonCore = main.dead.filter((name) => !CORE_F.includes(name))
  const deadNonCoreTokens = deadNonCore.reduce((sum, name) => sum + tokensOf(name), 0)

  const beforeTokens = FIXTURE_TOOLS.reduce((sum, tool) => sum + tokensOf(tool.name), 0)
  const deadBefore = FIXTURE_TOOLS.filter((tool) => !CALLED_NAMES.includes(tool.name))
  const deadBeforeTokens = deadBefore.reduce((sum, tool) => sum + tokensOf(tool.name), 0)

  check('F1 默认配置下死 schema 占比 ≤5%（硬指标：开启但从未被调用的工具 / 全部进入请求的工具定义 token）',
    main.ratio <= 0.05,
    `${(main.ratio * 100).toFixed(2)}% = ${main.deadTokens}/${main.total} token；死工具=${main.dead.join(',') || '无'}`)
  check('F1b 默认配置下非 core 死 schema 归零（插件自己开的工具一个不剩）',
    deadNonCoreTokens === 0,
    `${((deadNonCoreTokens / Math.max(1, main.total)) * 100).toFixed(2)}% = ${deadNonCoreTokens}/${main.total} token`)
  const usedCore = CALLED_NAMES.filter((name) => CORE_F.includes(name))
  const keptCore = usedCore.filter((name) => main.real.includes(name))
  // chain 收窄到「上一轮」之后，core 的保护来源要拆开看（fixture：清理在 turn 6）：
  //   age 1（上一轮用过，callTurn 5）→ 仍在 chain 里，按 chain 保留（coreGrace 只在出链后才兜底）；
  //   age 5（5 轮前用过，callTurn 1）→ 0.5×(1−5/6)=0.0833 < 0.15 且已出链 → stale 清。
  // 旧的一条 4/4 断言实际编码的是「全历史 chain 永久免死」，与 protectCore:false 的设计相反。
  const recentCore = ['todo_write', 'skill']
  const staleCore = ['read']
  check('F2a 上一轮用过的 core 不被误杀（仍在 chain 窗口内，按 chain 保留）',
    recentCore.every((name) => keptCore.includes(name)),
    `留存=${keptCore.join(',')} / 全 core=${usedCore.join(',')}`)
  check('F2b 5 轮前用过、已出链的 core 被清（chain 不再永久免死）',
    staleCore.every((name) => !main.real.includes(name)),
    `被清=${staleCore.filter((name) => !main.real.includes(name)).join(',') || '无'} / 仍在=${staleCore.filter((name) => main.real.includes(name)).join(',') || '无'}`)

  // 对照：protectCore:true（core 全常开）—— 死 schema 结构性偏高，如实列出这个取舍
  const LEGACY_CORE = ['read', 'write', 'edit', 'ops_read_files', 'ops_grep', 'ops_glob', 'ops_bash', 'ops_inspect_local_file', 'todo_write', 'working_directory', 'skill', 'ask_user_question']
  const enabledProtect = await runFixture(true, LEGACY_CORE)
  const protectedRun = stat(enabledProtect)
  check('F3 对照（旧 12 个 core + protectCore:true）死 schema 明显更高：旧默认的代价已量化',
    protectedRun.ratio > main.ratio,
    `protectCore:true = ${(protectedRun.ratio * 100).toFixed(2)}%（${protectedRun.deadTokens}/${protectedRun.total}）`
      + ` vs 默认 = ${(main.ratio * 100).toFixed(2)}%（${main.deadTokens}/${main.total}）`)

  console.log(`\n  清理前：${FIXTURE_TOOLS.length} 工具 / ${beforeTokens} token，死 ${deadBefore.length} 个 / ${deadBeforeTokens} token = ${((deadBeforeTokens / Math.max(1, beforeTokens)) * 100).toFixed(2)}%`)
  console.log(`  清理后（默认配置）：${enabled.length} 工具 / ${main.total} token，死 ${main.dead.length} 个 = ${(main.ratio * 100).toFixed(2)}%（阈值 5%；参考基线 11k）`)
  console.log(`  下降：${(((beforeTokens - main.total) / Math.max(1, beforeTokens)) * 100).toFixed(1)}% token`)
}

// ── G. session.log 裁剪的交叉校验（防御性，不依赖宿主永远 append-only） ──
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]) })
  const agent = host.ensureAgent('a6')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1 })
  // 模拟「定长缓冲」：log 被截短，尾部 seq 小于已记录的游标
  agent.session.log = [{ type: 'tool/call', seq: 0, data: { turn: 1, callId: 'c1', name: 'ops_bash' } }]
  await host.emit('agent/pre-step', { agent, turn: 3, step: 1 })
  check('G1 检测到 log 变短时打一条 warn 并重置游标（不抛）',
    host.warns.some((m) => m.includes('session.log shrank')),
    host.warns.join(' | '))
  check('G2 裁剪后仍完成本轮清理（fail-open 照常）',
    host.infos.some((m) => m.includes('cleanup turn=3')),
    host.infos.join(' | '))
}

// ── G'. 未回调用：驻留期内受保护，超过驻留期必须真的过期 ──────────
// 这是 pendingExpiry 的装配级证据：`payload.turn` 真的一路传到 `collectHistory`，
// 配置也真的被读到了 —— 纯函数单测盖不到这一段接线。
{
  const log = logOf([{ turn: 1, name: 'workflow', answered: false }])
  const host = makeHost({
    log,
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.3, protect: [], pendingExpiryTurns: 2 },
  })
  const agent = host.ensureAgent('a7')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 1, step: 1 })
  check('G3 驻留期内（发出轮）不打过期日志',
    !host.infos.some((message) => message.includes('inflight expired')),
    host.infos.join(' | '))
  await host.emit('agent/pre-step', { agent, turn: 3, step: 1 })
  check('G4 超过驻留期仍未回 → 打 inflight expired 并带上工具名',
    host.infos.some((message) => message.includes('inflight expired turn=3') && message.includes('workflow')),
    host.infos.join(' | '))
}
// ── S1. output.schema 与 list 返回值的形状一致性（不依赖宿主校验器） ──
//
// 病灶：`released` 一直在 `execute` 的 `list` 返回值里（面板和 B5 都在读），但从未写进
// `output.schema.properties`，而顶层是 `additionalProperties: false`。测试里的假 host 不跑
// 宿主的输出校验，于是「声明与实现漂移」全绿通过，只有真宿主（或校验器收紧时）才报 ——
// 与 gate.current 那次 `type: ['string','null']` 同一个失败模式：测试绿、上线炸。
//
// 断言的取法很关键：**从真跑出来的返回值抽键**，与 schema 的 `properties` 双向对照。
// 不比对硬编码名单、也不比对 `LIST_KEYS` 常量 —— 那是第二份真相，只能保证「常量被用了两次」，
// 保证不了「返回值就是那个常量」。
//
// 两个 host 各跑一次：`showInUi:false` 覆盖「gate 不出现」、`showInUi:true` 覆盖「gate 出现」。
// 只跑一种配置，另一条的声明遗漏永远测不到；夹具默认 `showInUi:false`（上方 config），
// 单跑默认值等于把 gate 分支整段跳过。
// 用两个 host 而不是同一 host 跑两遍：同一 host 会共享 expiryCursor/forceDenied/lastCleanupTurn
// 等状态，第二次的返回值可能被第一次的副作用污染，showInUi 就不是唯一变量了。
{
  const problems = (node, path, out) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node.type)) out.push(`${path}.type 是数组 ${JSON.stringify(node.type)}（宿主只接受单个 type 字符串）`)
    if (node.type === 'array' && !node.items) out.push(`${path} 是 array 但缺 items`)
    for (const [key, child] of Object.entries(node.properties ?? {})) problems(child, `${path}.${key}`, out)
    if (node.items) problems(node.items, `${path}[]`, out)
    if (node.additionalProperties && typeof node.additionalProperties === 'object') problems(node.additionalProperties, `${path}.*`, out)
  }
  const listOf = async (gate) => {
    const host = makeHost({ gate })
    const agent = host.ensureAgent('s1')
    await host.emit('agent/created', { agent })
    const shape = await host.ctx.__tool.execute({ action: 'list' }, { agent })
    return { host, shape, schema: host.ctx.__tool.output.schema }
  }
  const off = await listOf({ enabled: false, limit: 5, showInUi: false })
  const on = await listOf({ enabled: false, limit: 5, showInUi: true })

  const shapeErrors = []
  problems(off.schema, 'output.schema', shapeErrors)
  check('S1-a schema 形状合法（type 非数组、array 有 items）', shapeErrors.length === 0, shapeErrors.join(' | '))

  // 正向：返回值里出现的键，schema 必须已声明（gate 不豁免 —— 出现了就必须声明）
  const declared = Object.keys(off.schema.properties ?? {})
  const missing = Object.keys(off.shape).filter((key) => !declared.includes(key))
  check('S1-b 返回值每个键都已在 schema 声明（showInUi:false）', missing.length === 0, `missing=${missing.join(',')}`)

  // 反向：schema 声明的键（除条件字段 gate）必须真的出现，且 required 的键都在。
  // 与 S1-b 分工不重叠，别当成冗余删掉：S1-b 防「返回值多字段」，这里防「schema 死字段」+「required 缺键」。
  const unused = declared.filter((key) => key !== 'gate' && !(key in off.shape))
  const requiredMissing = (off.schema.required ?? []).filter((key) => !(key in off.shape))
  check('S1-c schema 无死字段、required 键都出现（showInUi:false）',
    unused.length === 0 && requiredMissing.length === 0,
    `unused=${unused.join(',')} requiredMissing=${requiredMissing.join(',')}`)

  // showInUi:true：gate 出现 → 必须已声明；其余键照样正向检查
  const onMissing = Object.keys(on.shape).filter((key) => !declared.includes(key))
  check('S1-d showInUi:true 时 gate 出现且已声明',
    Object.prototype.hasOwnProperty.call(on.shape, 'gate') && onMissing.length === 0,
    `gate=${Object.prototype.hasOwnProperty.call(on.shape, 'gate')} missing=${onMissing.join(',')}`)
}

// ── W1/W2. expiry 接线：入队 → 超窗禁止 → list.expiring 可见 → 结果回来解禁 ──
//
// 纯函数测试（tests/expiry.test.mjs 的 E1–E5）盖不到这段接线：`payload.turn` 有没有一路
// 传到 `evaluateExpiry`、`cleanup.expiry.stableTurns` 有没有读对、deny 有没有真的经
// `applyTo` 落到 `restrict`、`list.expiring` 有没有把 `expiryDenied` 报出来。
// 这里全走装配后的路径。
//
// dropThreshold 设 0：本段只验 expiry，不能让 cleanup 顺手把 edit 卸掉 —— 否则
// released 与 expiring 混在一起，W1c 就分不清「清理卸的」还是「结果未回禁的」。
{
  const log = logOf([{ turn: 1, name: 'edit' }, { turn: 3, name: 'edit', callId: 'c9', answered: false }])
  const host = makeHost({
    log,
    cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0, protect: [] },
  })
  const agent = host.ensureAgent('w1')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 6, step: 1 })
  const listed = await host.ctx.__tool.execute({ action: 'list' }, { agent })
  const allows = host.allows.get('w1') ?? []
  check('W1a 结果迟迟未回且超出 stableTurns → expiring 报出该工具',
    (listed.expiring ?? []).includes('edit'), `expiring=${JSON.stringify(listed.expiring)}`)
  check('W1b 真的走 restrict：allow 里已无 edit', !allows.includes('edit'), allows.join(','))
  check('W1c 与 released 分开报（本次清理没卸 edit）',
    !(listed.released ?? []).includes('edit'), `released=${JSON.stringify(listed.released)}`)
  check('W1d 打一条 expiry 日志（可观测：turn/denied/pending 都在）',
    host.infos.some((m) => m.includes('expiry turn=6') && m.includes('edit') && m.includes('pending=')),
    host.infos.join(' | '))

  // 结果补回（真实到达，不是折叠重写）：下一轮全量重算 → 解禁
  log.push({ type: 'tool/result', seq: 900, data: { callId: 'c9', message: { role: 'tool', content: 'ok' } } })
  await host.emit('agent/pre-step', { agent, turn: 7, step: 1 })
  const listed2 = await host.ctx.__tool.execute({ action: 'list' }, { agent })
  const allows2 = host.allows.get('w1') ?? []
  check('W2 结果到达后下一轮解禁（expiring 空、edit 回到 allow）',
    (listed2.expiring ?? []).length === 0 && allows2.includes('edit'),
    `expiring=${JSON.stringify(listed2.expiring)} allows=${allows2.join(',')}`)
}

// ── X1. 装配级：seq=0 的未回 call 也能进 expiry 队列（游标初值 -1）──
//
// 与 history.test.mjs 的 T10 同一件事的两面：T10 证 `usage` 不丢 seq=0，这里证
// `expiryCursor` 不丢 —— 两者原来是两个独立的 0 初值，改一处忘另一处就会只剩半条通路。
{
  const log = [{ type: 'tool/call', seq: 0, data: { turn: 1, step: 1, callId: 'x0', name: 'edit', arguments: '{}' } }]
  const host = makeHost({ log, cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0, protect: [] } })
  const agent = host.ensureAgent('x1')
  await host.emit('agent/created', { agent })
  await host.emit('agent/pre-step', { agent, turn: 3, step: 1 })
  const listed = await host.ctx.__tool.execute({ action: 'list' }, { agent })
  check('X1 seq=0 的未回 call 在 turn 3 进入 expiring（游标初值 -1）',
    (listed.expiring ?? []).includes('edit'), `expiring=${JSON.stringify(listed.expiring)}`)
}

// ── 汇总 ────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok)
// ── X2. compile() 后 SELF_TOOLS 恒在 allow（不被 restrictableNames 滤除）──
//
// 病灶（v0.5.16 及更早）：compile() 先 `for (const name of SELF_TOOLS) allow.add(name)`，
// 之后又有一段「不在 restrictableNames 里就滤掉」的逻辑，把 SELF_TOOLS 一并滤除。
// 后果：模型看不见 tool_permission/tool_toggle → 收窄后无法再打开任何工具，
// 等于把自己锁在门外。
//
// 注入方式：makeHost 的 view() 对 agent.id==='x2' 返回「不含 SELF_TOOLS 的
// restrictableNames」，其余 agent 不受影响（避免污染 B1/E2 等既有用例）。
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]) })
  // 覆写宿主级 view：只对 x2 收窄 restrictableNames
  const origNames = host.ctx.tools.names
  host.ctx.tools.names = (agent) => {
    const n = origNames(agent)
    if (agent?.id === 'x2') {
      return { ...n, restrictable: new Set(['ops_bash', 'read', 'workflow']) }
    }
    return n
  }
  const agent = host.ensureAgent('x2')
  await host.emit('agent/created', { agent })
  const allows = host.allows.get('x2') ?? []
  check('X2-a compile() 后 tool_permission 仍在 allow（不被滤除）', allows.includes('tool_permission'), allows.join(','))
  check('X2-b compile() 后 tool_toggle 仍在 allow（不被滤除）', allows.includes('tool_toggle'), allows.join(','))
}

// ── X3. SELF_TOOLS 绕过 deny（forceDenied/expiryDenied 也不得删掉开关工具）──
//
// 病灶（v0.5.17 及更早）：compile() 前段保住了 SELF_TOOLS，但末尾的 deny 循环
// 在它之后运行且不豁免 —— 只要 forceDenied/expiryDenied 含 tool_permission，
// 开关工具就会在最后一步被删，模型再也开不回来。
// 实测丢失点：turn22 seq3013->3027、turn26 seq3631->3807，中间均无 tp 调用。
{
  const host = makeHost({ log: logOf([{ turn: 1, name: 'ops_bash' }]) })
  const agent = host.ensureAgent('x3')
  await host.emit('agent/created', { agent })
  // 显式 deny 掉开关工具：这是最容易触发「模型被锁在门外」的配置
  await host.ctx.__tool.execute({ action: 'off', names: ['tool_permission', 'tool_toggle'], scope: 'session' }, { agent })
  const allows = host.allows.get('x3') ?? []
  check('X3-a deny 不含 effect 时 tool_permission 仍在 allow', allows.includes('tool_permission'), allows.join(','))
  check('X3-b deny 不含 effect 时 tool_toggle 仍在 allow', allows.includes('tool_toggle'), allows.join(','))
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.extra ? ` — ${r.extra}` : ''}`)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)

if (failed.length > 0) process.exitCode = 1
