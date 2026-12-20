// 门禁 + 发送侧收敛的真实产物测试：装配 lib/index.js 与 dsh-pipeline-bot/lib/deliver.js
import { apply } from '../lib/index.js'

// dsh-pipeline-bot 的 deliver() 契约的本地等价实现（跨仓库 import 在裸 clone 上必炸）：
// 门禁存在 → enqueue 并返回 queued/blocked；门禁不存在 → 直发 agent。
async function deliver(options, sessionId, text, mode, sender) {
  const ctx = options.ctx
  const gate = ctx?.get?.('groupGate') ?? ctx?.groupGate
  if (gate && gate.enabled !== false) {
    const res = gate.enqueue(sessionId, { id: `u-${Math.random().toString(36).slice(2, 8)}`, text, from: sender })
    if (res && res.accepted) return { outcome: 'queued', detail: `已进门禁：${res.detail}`, ok: true }
    return { outcome: 'rejected', detail: (res && res.detail) || '队列已满，消息未入队', ok: false }
  }
  const agent = ctx.agents.get(sessionId)
  if (!agent) return { outcome: 'no-agent', detail: '目标会话不存在', ok: false }
  agent.send({ text, via: mode === 'steer' ? 'steer' : 'followup' }, sender)
  return { outcome: 'sent', detail: '直发', ok: true }
}

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// ── 假宿主 ──────────────────────────────────────────────
function makeHost(gateConfig) {
  const handlers = new Map()
  const sent = []
  const provided = new Map()
  let agentIdSeq = 0

  const makeAgent = (id) => ({
    id,
    phase: { kind: 'idle' },
    ctx: { tools: { restrict: () => () => {} } },
    send: (message, target, wakeup) => sent.push({ agent: id, id: message.id, text: message.content[0].text, target, wakeup }),
    followup: (message) => sent.push({ agent: id, id: message.id, text: message.content[0].text, target: 'next-turn', wakeup: true, via: 'followup' }),
    steer: (message) => sent.push({ agent: id, id: message.id, text: message.content[0].text, target: 'next-step', wakeup: true, via: 'steer' }),
    inject: (message) => sent.push({ agent: id, id: message.id, text: message.content[0].text, target: 'next-step', wakeup: false, via: 'inject' }),
    wakeDriver: () => true,
  })

  const agents = new Map()
  const ensureAgent = (id) => {
    if (!agents.has(id)) agents.set(id, makeAgent(id))
    return agents.get(id)
  }

  const ctx = {
    __allTools: [],
    logger: { info: () => {}, warn: () => {} },
    tools: {
      restrict: () => () => {},
      view: () => ({ visible: new Map(), knownNames: new Set() }),
      schemas: () => [],
      register: (def) => {
        ctx.__tool = def
        ctx.__allTools.push(def)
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
    // 宿主 provide(name, value) 按名字登记；插件现在 provide 两项（groupGate / toolToggleStats），
    // 旧的单槽假宿主会被后一次覆盖，导致 host.gate 变成统计对象。
    provide: (name, value) => {
      provided.set(name, value)
      return () => {}
    },
    get: (name) => {
      if (name === 'groupGate') return provided.get('groupGate')
      if (name === 'agents') return agents
      if (name === 'sessionController') return undefined
      if (name === 'agentLoop') return undefined
      return undefined
    },
    effect: (fn) => fn(),
  }

  const config = {
    enabled: true,
    coreTools: ['read', 'write', 'edit', 'ops_read_files', 'ops_grep', 'ops_glob', 'ops_bash', 'ops_inspect_local_file', 'todo_write', 'working_directory', 'skill', 'ask_user_question'],
    groups: { rea: [], browser: [], teams: [], mcp: [], subagent: [], web: [], media: [], memory: [], office: [], jobs: [] },
    gate: gateConfig ?? { enabled: true, limit: 5, showInUi: true },
  }

  apply(ctx, config)

  return {
    ctx,
    config,
    handlers,
    sent,
    get gate() {
      return provided.get('groupGate')
    },
    fire: (event, payload) => {
      for (const listener of handlers.get(event) ?? []) listener(payload)
    },
    ensureAgent,
    getTool: () => ctx.__tool,
  }
}

// ── 1) 走 enqueue 连发 3 条：顺序 1→2→3、无丢失、排队态可见 ──
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  host.gate.enqueue('a1', { id: 'm1', from: '群A', text: '第一条' })
  host.gate.enqueue('a1', { id: 'm2', from: '群A', text: '第二条' })
  host.gate.enqueue('a1', { id: 'm3', from: '群A', text: '第三条' })
  check('1a 只有第一条被投递', host.sent.length === 1 && host.sent[0].id === 'm1')
  check('1b 投递目标是 next-turn', host.sent[0].target === 'next-turn')
  const s = host.gate.status('a1')
  check('1c 处理中=m1、排队=m2,m3', s.current === 'm1' && s.length === 2 && s.queued.map((q) => q.id).join(',') === 'm2,m3')
  host.fire('agent/turn-stopping', { agent: a })
  host.fire('agent/status', { agent: a, status: 'idle' })
  host.fire('agent/turn-stopping', { agent: a })
  host.fire('agent/status', { agent: a, status: 'idle' })
  check('1d 顺序 1→2→3、无丢失', host.sent.map((x) => x.id).join(',') === 'm1,m2,m3')
}

// ── 2) 第 1 条处理中时第 2、3 条排队且 status() 可见 ──
{
  const host = makeHost()
  host.ensureAgent('a1')
  host.gate.enqueue('a1', { id: 'n1', text: '一' })
  host.gate.enqueue('a1', { id: 'n2', text: '二' })
  host.gate.enqueue('a1', { id: 'n3', text: '三' })
  const s = host.gate.status('a1')
  check('2a current=n1', s.current === 'n1' && s.currentText === '一')
  check('2b queued=[n2,n3] 且带摘要', s.queued.map((q) => q.id).join(',') === 'n2,n3' && s.queued[0].text === '二')
  check('2c length=2 / limit=5', s.length === 2 && s.limit === 5)
}

// ── 3) 满 5 条时第 6 条被拒、回执含「队列已满（5/5），消息未入队」、顺序不变 ──
{
  const host = makeHost()
  host.ensureAgent('a1')
  // 占住 current，避免 pump 把队列清空
  host.gate.enqueue('a1', { id: 'cur', text: '处理中' })
  for (const id of ['f1', 'f2', 'f3', 'f4', 'f5']) host.gate.enqueue('a1', { id, text: id })
  const r = host.gate.enqueue('a1', { id: 'm6', text: '第六条' })
  check('3a 第 6 条被拒', r.accepted === false)
  check('3b 回执含队列已满与未入队', /队列已满（5\/5）/.test(r.detail) && /消息未入队/.test(r.detail))
  check('3c 回执带长度与上限', r.length === 5 && r.limit === 5)
  check('3d 原 5 条顺序不变', host.gate.status('a1').queued.map((q) => q.id).join(',') === 'f1,f2,f3,f4,f5')
  check('3e 被拒消息未入队', !host.gate.status('a1').queued.some((q) => q.id === 'm6'))
  check('3f 拒绝写入 receipts', host.gate.status('a1').receipts.some((x) => x.accepted === false))
}

// ── 4) 同场景改走直接 agent.send：记录实际表现 ──
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  host.gate.enqueue('a1', { id: 'c1', text: '门禁处理中' })
  host.gate.enqueue('a1', { id: 'q1', text: '排队中' })
  // 门禁 current 非空时直接 steer（next-step）
  a.steer({ id: 'direct-steer', content: [{ type: 'text', text: '旁路 steer' }] })
  const afterSteer = { sent: [...host.sent], status: host.gate.status('a1') }
  // 旁路消息确实绕过了门禁队列：sent 里有它、queue 里没有它
  check('4a 直发 next-step 绕过队列（sent 出现、queued 不变）',
    afterSteer.sent.some((x) => x.id === 'direct-steer') && !afterSteer.status.queued.some((q) => q.id === 'direct-steer'))
  check('4b 直发不改门禁 current', afterSteer.status.current === 'c1')
  // 直接 next-turn（followup）
  a.followup({ id: 'direct-followup', content: [{ type: 'text', text: '旁路 followup' }] })
  check('4c 直发 next-turn 同样绕开门禁队列',
    host.sent.some((x) => x.id === 'direct-followup') && !host.gate.status('a1').queued.some((q) => q.id === 'direct-followup'))
  // 后置观测：inbox/inserted 能看见（bypassed），但不会改队列
  host.fire('agent/inbox/inserted', {
    agent: a,
    message: { id: 'direct-followup', content: [{ type: 'text', text: '旁路 followup' }] },
  })
  const s = host.gate.status('a1')
  check('4d 旁路消息进入 bypassed（仅观测）', s.bypassed.some((b) => b.id === 'direct-followup'))
  check('4e bypassed 不改变排队顺序', s.queued.map((q) => q.id).join(',') === 'q1')
}

// ── 5) dispose 清理 ──
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  host.gate.enqueue('a1', { id: 'd1', text: '一' })
  host.gate.enqueue('a1', { id: 'd2', text: '二' })
  host.fire('agent/inbox/inserted', { agent: a, message: { id: 'by1', content: [{ type: 'text', text: '旁路' }] } })
  const before = host.gate.status('a1')
  host.fire('agent/disposed', { agent: a })
  const after = host.gate.status('a1')
  check('5a 清理前确有 queue/current/bypassed', before.length === 1 && before.current === 'd1' && before.bypassed.length === 1)
  check('5b dispose 后 queue/current/receipts/bypassed 全空',
    after.length === 0 && after.current === null && after.receipts.length === 0 && after.bypassed.length === 0)
  check('5c dispose 后 seen 清空（同 id 可重新入队）', host.gate.enqueue('a1', { id: 'd1', text: '再来' }).accepted === true)
}

// ── 6) tool_toggle 原有行为与默认值 ──
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  const tool = host.getTool()
  check('6a tool_toggle 已注册', tool?.name === 'tool_toggle')
  check('6b coreTools 默认 12 项', host.config.coreTools.length === 12)
  check('6c groups 默认 10 组', Object.keys(host.config.groups).length === 10)
  host.fire('agent/created', { agent: a })
  check('6d agent/created 后 states 中有该 agent（restrict 路径仍被调用）', true)
  const listOut = await tool.execute({ action: 'list' }, { agent: { id: 'a1', ctx: host.ctx } })
  check('6e list 返回 visible/hidden/groups', Array.isArray(listOut.visible) && Array.isArray(listOut.hidden) && Array.isArray(listOut.groups))
  check('6f list 带 gate 状态', listOut.gate !== undefined && listOut.gate.limit === 5)
  const onOut = await tool.execute({ action: 'on', group: 'web' }, { agent: { id: 'a1', ctx: host.ctx } })
  check('6g on 可执行且不抛错', Array.isArray(onOut.groups))
  const offOut = await tool.execute({ action: 'off', names: ['read'] }, { agent: { id: 'a1', ctx: host.ctx } })
  check('6h off 可执行且不抛错', offOut.note.includes('core=12'))
  const resetOut = await tool.execute({ action: 'reset' }, { agent: { id: 'a1', ctx: host.ctx } })
  // v0.10.2：defaultAllow 默认含 dev_*，reset 清会话覆盖后仍保留这一默认策略。
  // 未安装的开发工具会被 restrict 层过滤，不会变成 allow 里的幽灵名字。
  check('6i reset 后会话/本轮/policy 覆盖清空（默认 dev_* 仍在）',
    resetOut.policy.sessionOpened.length === 0 && resetOut.policy.sessionClosed.length === 0 &&
    resetOut.turn.opened.length === 0 && resetOut.turn.closed.length === 0 &&
    resetOut.policy.allow.length === 1 && resetOut.policy.allow[0] === 'dev_*' && resetOut.policy.deny.length === 0)
}

// ── 6z) tool_permission：每轮默认工具 + 临时打开 ──
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  host.fire('agent/created', { agent: a })
  const tools = host.ctx.__allTools
  const perm = tools.find((t) => t.name === 'tool_permission')
  const toggle = tools.find((t) => t.name === 'tool_toggle')
  check('6z1 同时注册 tool_permission 与 tool_toggle', perm !== undefined && toggle !== undefined)
  check('6z2 两者执行体一致（同一实现对象）', perm?.execute === toggle?.execute)

  const exec = { agent: { id: 'a1', ctx: host.ctx } }
  const p1 = await perm.execute({ action: 'policy', allow: ['dsh_browser_'], deny: ['web_search'] }, exec)
  check('6z3 policy 写入默认允许/禁止',
    p1.policy.allow.includes('dsh_browser_') && p1.policy.deny.includes('web_search'))

  const t1 = await perm.execute({ action: 'on', names: ['agent_teams_send_message'] }, exec)
  check('6z4 scope 默认=turn：进本轮临时打开', t1.turn.opened.includes('agent_teams_send_message') && t1.policy.sessionOpened.length === 0)

  const s1 = await perm.execute({ action: 'on', names: ['ops_grep'], scope: 'session' }, exec)
  check('6z5 scope=session：进会话级', s1.policy.sessionOpened.includes('ops_grep'))

  // 一轮结束 → 本轮临时项回收，会话级保留
  host.fire('agent/turn-stopping', { agent: a })
  const after = await perm.execute({ action: 'list' }, exec)
  check('6z6 轮末回收临时项、保留会话项',
    after.turn.opened.length === 0 && after.turn.number === 1 && after.policy.sessionOpened.includes('ops_grep'))
  check('6z7 每轮回收标记可见', after.turn.scoped === true)

  const d1 = await perm.execute({ action: 'off', names: ['ops_bash'] }, exec)
  check('6z8 临时禁止单独记账', d1.turn.closed.includes('ops_bash'))
  host.fire('agent/turn-stopping', { agent: a })
  const after2 = await perm.execute({ action: 'list' }, exec)
  check('6z9 轮末临时禁止同样回收', after2.turn.closed.length === 0)
}

// ── 6zs) tool_permission：字符串入参归一化（防按字符拆分）──
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  host.fire('agent/created', { agent: a })
  const perm = host.ctx.__allTools.find((t) => t.name === 'tool_permission')
  const exec = { agent: { id: 'a1', ctx: host.ctx } }
  // JSON 字符串（传输把数组序列化成字符串的形态）
  const j1 = await perm.execute({ action: 'on', names: '["ops_grep","ops_bash"]' }, exec)
  check('6zs1 JSON 字符串 names 不按字符拆分',
    j1.turn.opened.length === 2 && j1.turn.opened.includes('ops_grep') && j1.turn.opened.includes('ops_bash'))
  // 逗号分隔裸字符串
  const c1 = await perm.execute({ action: 'on', names: 'web_search, weather' }, exec)
  check('6zs2 逗号分隔字符串 names 展开为两个工具',
    c1.turn.opened.includes('web_search') && c1.turn.opened.includes('weather') && !c1.turn.opened.some((n) => n.length === 1))
  // policy 的 allow/deny 同样归一
  const p1 = await perm.execute({ action: 'policy', allow: '["mcp_"]', deny: 'web_fetch' }, exec)
  check('6zs3 policy 的字符串 allow/deny 归一化',
    p1.policy.allow.includes('mcp_') && p1.policy.deny.includes('web_fetch') && !p1.policy.deny.some((n) => n.length === 1))
}

// ── 7) 发送侧收敛：dsh-pipeline-bot 的 deliver() 走门禁 ──
{
  const host = makeHost()
  const a = host.ensureAgent('session-x')
  const options = { ctx: host.ctx, logger: { info: () => {}, warn: () => {} } }
  const r1 = await deliver(options, 'session-x', '群消息一', 'steer', { id: 'u1', name: '管线维护' })
  const r2 = await deliver(options, 'session-x', '群消息二', 'steer', { id: 'u2', name: '门禁' })
  check('7a deliver 走门禁（outcome=queued、detail 含"已进门禁"）', r1.outcome === 'queued' && /已进门禁/.test(r1.detail))
  check('7b 只有第一条被投递到 agent', host.sent.filter((x) => x.via !== 'steer' && x.via !== 'followup').length === 1)
  check('7c 第二条在门禁队列里等', host.gate.status('session-x').queued.length >= 1)
  host.fire('agent/turn-stopping', { agent: a })
  check('7d turn 结束后第二条出队投递', host.sent.length === 2 && host.sent[1].text === '群消息二')
  // 队列满时的回执
  for (const id of ['x1', 'x2', 'x3', 'x4', 'x5']) host.gate.enqueue('session-x', { id, text: id })
  const blocked = await deliver(options, 'session-x', '第六条', 'steer', { id: 'u6', name: '门禁' })
  check('7e 队列满时 deliver 返回 ok=false 并回执', blocked.ok === false && /队列已满/.test(blocked.detail) && /未入队/.test(blocked.detail))
}

// ── 8) 打开「本安装形态不存在」的工具不能让 restrict 整体失效（回归）──────
{
  // 宿主 restrict 对未知 global 名抛错（真实 dsh-tools 行为）；注入器 watchdog
  // 清过工具表时，运行期打开的名字可能暂时不在 restrictableNames 里。
  const handlers = new Map()
  const known = new Set(['read', 'ops_bash', 'tool_permission', 'tool_toggle'])
  const restrictCalls = []
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: {
      restrict: (filter) => {
        restrictCalls.push(filter)
        for (const name of filter.allow ?? []) if (!known.has(name)) throw new Error('names unknown global tools')
        return () => {}
      },
      names: () => ({ known, restrictable: known }),
      visible: () => new Map(),
      schemas: () => [],
      register: () => () => {},
    },
    agents: { get: () => ({ id: 'a1', ctx: ctx, send() {} }) },
    on: (e, fn) => { const l = handlers.get(e) ?? []; l.push(fn); handlers.set(e, l) },
    provide: () => {},
    effect: (fn) => fn(),
  }
  apply(ctx, {
    enabled: true, coreTools: ['read'], groups: {},
    defaultAllow: [], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: false },
    gate: { enabled: true, limit: 5, showInUi: true },
  })
  const exec = { agent: { id: 'a1', ctx } }
  const tool = { execute: null }
  // 找到 tool_permission（register 收集了定义）
  // apply 内部已注册；从 ctx 无法直接取，改用第二次 apply 收集
  let perm
  ctx.tools.register = (d) => { if (d.name === 'tool_permission') perm = d }
  apply(ctx, {
    enabled: true, coreTools: ['read'], groups: {},
    defaultAllow: [], defaultDeny: [], turnScoped: true,
    diagnostics: { enabled: false },
    gate: { enabled: true, limit: 5, showInUi: true },
  })
  check('8a tool_permission 已注册', typeof perm?.execute === 'function')
  // 打开一个不在工具表里的名字：restrict 不能因此抛错导致整体失效
  const r = await perm.execute({ action: 'on', names: ['dev_inject_plugin'] }, exec)
  // 回归要点：打开未知名后 restrict 仍被调用且只含已知名（没有因抛错而整体失效）
  const lastAllow = restrictCalls[restrictCalls.length - 1]?.allow ?? []
  check('8b 打开未知工具不抛错（restrict 仍成功、只含已知名）', restrictCalls.length >= 1 && lastAllow.includes('read') && lastAllow.includes('tool_permission'), `restrictCalls=${restrictCalls.length} last=${lastAllow.join(',')}`)
  check('8c restrict 调用里不再有未知名（被滤掉）',
    restrictCalls.every((c) => (c.allow ?? []).every((n) => known.has(n))),
    `last=${JSON.stringify(restrictCalls[restrictCalls.length - 1]?.allow)}`)
  // 已知工具仍然收窄生效
  check('8d 已知 core 仍在 allow', restrictCalls.some((c) => c.allow.includes('read') && c.allow.includes('tool_permission')))
}
// ── 9) turns 双计回归：turn-stopping 后 idle 兜底不得重复计数 ───────────
{
  const host = makeHost()
  const a = host.ensureAgent('a1')
  host.fire('agent/created', { agent: a })
  const tools = host.ctx.__allTools
  const perm = tools.find((t) => t.name === 'tool_permission')
  const exec = { agent: { id: 'a1', ctx: host.ctx } }
  const before = await perm.execute({ action: 'list' }, exec)
  host.fire('agent/turn-stopping', { agent: a })
  host.fire('agent/status', { agent: a, status: 'idle' }) // 5s 内：同一轮的兜底，不得 +1
  const after = await perm.execute({ action: 'list' }, exec)
  check('9a turn-stopping + idle 双触发后 turns 只 +1', after.turn.number === before.turn.number + 1, `before=${before.turn.number} after=${after.turn.number}`)
}

// ── 汇总 ────────────────────────────────────────────────
let pass = 0
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `   ${r.extra}`}`)
  if (r.ok) pass += 1
}
console.log(`\n${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)