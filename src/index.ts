/**
 * dsh-tool-toggle —— 会话级工具开关（省 token）
 *
 * 思路：不卸载插件、不重启，用 `tools.restrict()` 把"继承面"的工具按白名单收窄。
 *  - 默认只放行 CORE_TOOLS（那几个真正每轮都用的）
 *  - 其余工具在下一轮请求的 schema 里直接消失 → 前缀 token 立减
 *  - 模型/用户通过 tool_toggle 工具按需打开分组
 *
 * 为什么 restrict 能省 token：dsh-tools 的 wireSchemas() 用 `view(scope).visible`
 * 生成 tools 数组；restrict 给该 scope 的 inherited surface 加 filter，
 * 被过滤掉的工具既不进 schema 也不进 lookup。
 *
 * 开关存在 agent session 的 plugin 记录里（按 agent 隔离），
 * 重启会话后回到默认集合；显式"常开"的会写进 config 的 alwaysOn。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const name = '@dsh-external/dsh-tool-toggle'
export const inject = ['tools', 'agents']

/** 这些工具永远放行（连 restrict 都不参与，省一次计算） */
const ALWAYS_VISIBLE = new Set(['run_code'])

/** 默认核心工具：不确定就留空的分类，工具名写全名 */
export const Config = z.object({
  /** 总开关：false 时本插件完全不生效（回归原始全量 schema） */
  enabled: z.boolean().default(true),
  /** 默认放行的工具名（未列出的工具默认隐藏） */
  coreTools: z
    .array(z.string())
    .default([
      'read',
      'write',
      'edit',
      'ops_read_files',
      'ops_grep',
      'ops_glob',
      'ops_bash',
      'ops_inspect_local_file',
      'todo_write',
      'working_directory',
      'skill',
      'ask_user_question',
    ]),
  /** 分组定义：group -> 工具名列表（tool_toggle 打开一组 = 放行这组） */
  groups: z
    .dict(z.array(z.string()))
    .default({
      rea: ['rea-mcp', '@deepseek-ai/dsh-mcp-client'],
      browser: ['dsh_browser_'],
      teams: ['agent_teams_'],
      mcp: ['mcp_connector_'],
      subagent: ['subagent', 'subagent_fork', 'send_message', 'list_agents', 'interrupt_agent'],
      web: ['web_search', 'web_fetch'],
      media: ['read_image', 'modlens_read_image', 'render_ui', 'validate_dsh_ui'],
      memory: ['hindsight_'],
      office: ['present'],
      jobs: ['ops_bash'],
    }),
  /**
   * 每轮默认：不需要任何调用就生效的允许/禁止清单（模式串，支持 name、prefix*、prefix_）。
   *
   * 与 `tool_permission` 的会话级默认叠加，优先级：禁止 > 允许 > coreTools。
   */
  defaultAllow: z.array(z.string()).default([]),
  defaultDeny: z.array(z.string()).default([]),
  /**
   * 临时打开/禁止是否只作用于**当前一轮**：
   * true（默认）—— 本轮结束后自动回收，下一轮回到默认集合；
   * false —— 临时操作等同会话级操作，直到手动 reset。
   */
  turnScoped: z.boolean().default(true),
  /**
   * 群消息门禁：同一 agent 内把群消息**串行化**，处理一条再接一条。
   *
   * 为什么需要：宿主 `Inbox.claim()` 会把 `next-step` 目标的消息在**同一轮**
   * 里整体取走（`claim(target,turn)` 取全部 nextStep），群内互发一密就被合并成
   * 一轮并发处理。门禁改为按 `next-turn` 投递 —— 运行时的 `claim` 对 nextTurn
   * 只取 1 条（`mutate('next-turn', 0, 1, ...)`），于是天然一条一轮、FIFO。
   */
  gate: z.object({
    /** 总开关：false 时完全不介入入站路径 */
    enabled: z.boolean().default(true),
    /** 队列上限（条）；达到上限后拒绝新消息并回执发送方，不丢不合并已排队消息 */
    limit: z.number().default(5),
    /** 是否把队列状态暴露给 UI（tool_toggle 输出 + groupGate 服务） */
    showInUi: z.boolean().default(true),
  }),
})

export interface PluginConfig {
  enabled: boolean
  coreTools: string[]
  groups: Record<string, string[]>
  defaultAllow: string[]
  defaultDeny: string[]
  turnScoped: boolean
  gate: { enabled: boolean; limit: number; showInUi: boolean }
}

type ToolExec = {
  name: string
  agent?: { id: string; ctx: Context }
}

type ToolsService = {
  restrict(filter: { allow?: string[]; deny?: string[] }): () => void
  view(scope: unknown): { visible: Map<string, unknown>; knownNames: Set<string> }
  schemas(scope: unknown): Array<{ name: string }>
  register(def: unknown): () => void
}

type AppContext = Context & {
  tools: ToolsService
  agents: { get(id: string): { id: string; ctx: Context } | undefined }
  on(event: string, listener: (...args: any[]) => any): () => void
}

/** 每个 agent 一个开关状态 */
type AgentState = {
  /** 会话级追加（tool_permission scope:"session" 的 on） */
  extra: Set<string>
  /** 会话级禁止（scope:"session" 的 off / policy 的 deny） */
  denied: Set<string>
  /** 会话级默认允许（policy allow），每轮都生效 */
  policyAllow: Set<string>
  /** 会话级默认禁止（policy deny），每轮都生效且压过允许 */
  policyDeny: Set<string>
  /** 本轮临时打开（默认，下一轮自动回收） */
  turnExtra: Set<string>
  /** 本轮临时禁止 */
  turnDenied: Set<string>
  /** 已结束的轮数（自增，仅用于展示"这是第几轮） */
  turns: number
  /** 当前生效的 restrict disposer */
  dispose?: () => void
  /** 上次编译出的 allow 集合（变了才重建，避免无谓的 tools/change 抖动） */
  applied?: string
}

const MATCH_PREFIX = (): boolean => true

/** 一条被门禁接纳的群消息（FIFO 队列元素） */
type GateItem = {
  /** 稳定标识：同一个 id 重复入队会被判定为重复，不产生第二条 */
  id: string
  /** 谁发的（群成员名 / 会话名），用于 UI 与回执 */
  from: string
  /** 正文 */
  text: string
  /** 入队时间（ms） */
  at: number
  /** 是否由门禁投递（false = 旁路进入 inbox，仅登记用于展示） */
  managed: boolean
}

/** 拒绝回执：队列满时返回给发送方 */
type GateReceipt = {
  at: number
  accepted: boolean
  detail: string
  length: number
  limit: number
}

/** 每个 agent 一条门禁状态（与 states 同构、按 agent 隔离） */
type AgentGate = {
  /** 排队中（不含正在处理的那条） */
  queue: GateItem[]
  /** 正在处理的那条（已投递、尚未 turn 结束） */
  current?: GateItem
  /** 已用 id，用于去重 */
  seen: Set<string>
  /** 自增序号，保证 FIFO 与 UI 展示的稳定顺序 */
  seq: number
  /** 回执（发送方/UI 可读，最多保留 20 条） */
  receipts: GateReceipt[]
  /**
   * 旁路消息：没走 `enqueue` 直接进了 inbox 的那些（`agent/inbox/inserted` 后置观测）。
   * 只用于让 UI 看见「这条没进门禁」，**不能拒绝、不能改顺序**。
   */
  bypassed: GateItem[]
  /** 驱动下一轮的定时器（只在投递失败重试时使用，正常路径不需要） */
  timer?: ReturnType<typeof setTimeout>
}

/** 门禁对外的只读视图（面板/其他插件读取） */
export interface GateStatus {
  enabled: boolean
  limit: number
  /** 正在处理的消息 id（无则 null） */
  current: string | null
  /** 正在处理的正文摘要 */
  currentText: string | null
  /** 排队中，按 FIFO 顺序 */
  queued: Array<{ id: string; from: string; text: string; at: number }>
  /** 队列长度 */
  length: number
  /** 最近回执 */
  receipts: GateReceipt[]
  /** 旁路进 inbox、没走门禁的消息（仅观测） */
  bypassed: Array<{ id: string; text: string; at: number }>
}

/** 一个 group 的模式是否匹配某个工具名（支持精确名 / 前缀 / 通配 agent_teams_） */
function matchesTool(name: string, pattern: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  if (pattern.endsWith('_')) return name.startsWith(pattern)
  if (pattern.startsWith('@')) return name.startsWith(pattern)
  return name === pattern
}

export function apply(ctx: AppContext, config: PluginConfig): void {
  if (!config.enabled) {
    ctx.logger?.info?.('[dsh-tool-toggle] disabled by config')
    return
  }

  const states = new Map<string, AgentState>()

  // ── 群消息门禁（与 states 并列，互不干扰） ──
  const gates = new Map<string, AgentGate>()

  const gateOf = (agentId: string): AgentGate => {
    let gate = gates.get(agentId)
    if (!gate) {
      gate = { queue: [], seen: new Set<string>(), seq: 0, receipts: [], bypassed: [] }
      gates.set(agentId, gate)
    }
    return gate
  }

  const summarize = (text: string): string => {
    const flat = text.replace(/\s+/g, ' ').trim()
    return flat.length <= 60 ? flat : `${flat.slice(0, 60)}…`
  }

  /** 把门禁状态整理成只读视图 */
  const statusOf = (agentId: string): GateStatus => {
    const gate = gates.get(agentId)
    return {
      enabled: config.gate.enabled,
      limit: config.gate.limit,
      current: gate?.current?.id ?? null,
      currentText: gate?.current ? summarize(gate.current.text) : null,
      queued: (gate?.queue ?? []).map((item) => ({
        id: item.id,
        from: item.from,
        text: summarize(item.text),
        at: item.at,
      })),
      length: gate?.queue.length ?? 0,
      receipts: (gate?.receipts ?? []).slice(-20),
      bypassed: (gate?.bypassed ?? []).slice(-10).map((item) => ({
        id: item.id,
        text: summarize(item.text),
        at: item.at,
      })),
    }
  }

  /**
   * 投递一条消息，并让它成为**单独的一轮**。
   *
   * 关键：`target` 用 `'next-turn'` 而不是 `'next-step'`。
   * 运行时的 `Inbox.claim(target, turn)` 对 nextStep 取**全部**、对 nextTurn 只取 1 条，
   * 所以 next-turn 才是"处理完一条才接下一条"的机制保证（FIFO 由 append 顺序给出）。
   */
  const deliver = (agentId: string, item: GateItem): boolean => {
    const agent = ctx.agents?.get?.(agentId) as
      | { send?: (message: unknown, target?: string, wakeup?: boolean) => void }
      | undefined
    if (!agent || typeof agent.send !== 'function') return false
    const message = {
      id: item.id,
      role: 'user',
      source: { kind: 'user', origin: 'dsh-tool-toggle:gate' },
      content: [{ type: 'text', text: item.text }],
    }
    try {
      agent.send(message, 'next-turn', true)
      return true
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-tool-toggle] gate deliver failed for ${agentId}: ${String(error)}`)
      return false
    }
  }

  /** 处理下一条：busy 时不动作，保证串行 */
  const pump = (agentId: string): void => {
    if (!config.gate.enabled) return
    const gate = gateOf(agentId)
    if (gate.current) return
    const next = gate.queue.shift()
    if (!next) return
    gate.current = next
    if (!deliver(agentId, next)) {
      // 投递失败：放回队首（不丢消息），稍后重试一次
      gate.queue.unshift(next)
      gate.current = undefined
      if (gate.timer) clearTimeout(gate.timer)
      gate.timer = setTimeout(() => {
        gate.timer = undefined
        pump(agentId)
      }, 250)
    }
  }

  /**
   * 收到一个入站群消息。
   *
   * 返回 accepted=false 表示**队列已满、这条没有入队**；调用方必须把它当作拒绝
   * （回执里的 detail 已包含"队列已满、消息未入队"、当前长度与上限）。
   * 已排队的消息顺序不变，也不会被覆盖或合并。
   */
  const enqueue = (
    agentId: string,
    input: { id?: string; from?: string; text: string },
  ): { accepted: boolean; detail: string; length: number; limit: number; position?: number } => {
    const limit = config.gate.limit
    if (!config.gate.enabled) {
      const item: GateItem = {
        id: input.id ?? `gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: input.from ?? 'unknown',
        text: input.text,
        at: Date.now(),
        managed: false,
      }
      deliver(agentId, item)
      return { accepted: true, detail: '门禁未启用，直接投递', length: 0, limit }
    }
    const gate = gateOf(agentId)
    const id = input.id ?? `gate-${gate.seq + 1}-${Date.now()}`
    // 去重：同一条消息重复入队不产生第二条（不是丢弃，是同一条只算一次）
    if (gate.seen.has(id) || gate.current?.id === id) {
      return { accepted: true, detail: '该消息已在队列或正在处理（未重复入队）', length: gate.queue.length, limit }
    }
    if (gate.queue.length >= limit) {
      const detail = `队列已满（${gate.queue.length}/${limit}），消息未入队`
      gate.receipts.push({ at: Date.now(), accepted: false, detail, length: gate.queue.length, limit })
      if (gate.receipts.length > 20) gate.receipts.splice(0, gate.receipts.length - 20)
      return { accepted: false, detail, length: gate.queue.length, limit }
    }
    gate.seq += 1
    const item: GateItem = { id, from: input.from ?? 'unknown', text: input.text, at: Date.now(), managed: true }
    gate.seen.add(id)
    gate.queue.push(item)
    pump(agentId)
    const position = gate.current?.id === id ? 0 : gate.queue.findIndex((queued) => queued.id === id) + 1
    return {
      accepted: true,
      detail: gate.current?.id === item.id ? '已入队并立即处理' : `已入队（第 ${position} 位）`,
      length: gate.queue.length,
      limit,
      position,
    }
  }

  /**
   * 一轮**真正结束**：清掉 current 并接下一条。
   *
   * 挂在 `agent/turn-stopping`（serial，语义是"这一轮马上关闭、模型不再欠回复"）——
   * 这是"本轮处理结束"最准确的等价点：此时该轮的 assistant 回复与工具调用都已收口，
   * 再投下一条才不会和上一轮抢同一轮上下文。
   * 另外用 `agent/status` 的 idle 作为兜底（reject/异常结束的轮不会走 turn-stopping）。
   */
  const finishTurn = (agentId: string): void => {
    const gate = gates.get(agentId)
    if (!gate || !gate.current) return
    gate.current = undefined
    pump(agentId)
  }

  ctx.on('agent/turn-stopping', ({ agent }: { agent: { id: string } }) => {
    if (!agent) return
    endTurnScope(agent.id)
    finishTurn(agent.id)
  })

  ctx.on('agent/status', (payload: { agent?: { id: string }; status?: string }) => {
    if (!payload?.agent || payload.status !== 'idle') return
    endTurnScope(payload.agent.id)
    finishTurn(payload.agent.id)
  })

  /**
   * 旁路观测：不经门禁直接进 inbox 的消息，登记进 `bypassed`（仅展示）。
   *
   * `agent/inbox/inserted` 是消息**已经进了 inbox 之后**才发的事件（emit，后置），
   * 所以这里只能记录「这条没走门禁」，既不能拒绝、也不能改它在宿主队列里的位置。
   */
  ctx.on('agent/inbox/inserted', (payload: { agent?: { id: string }; message?: unknown }) => {
    if (!config.gate.enabled || !config.gate.showInUi) return
    const agentId = payload?.agent?.id
    if (!agentId) return
    const gate = gateOf(agentId)
    const raw = payload?.message as
      | { id?: string; content?: Array<{ type?: string; text?: string }> }
      | undefined
    const id = String(raw?.id ?? '')
    // 门禁自己投递的那条不算旁路
    if (id !== '' && (gate.seen.has(id) || gate.current?.id === id)) return
    const text = Array.isArray(raw?.content)
      ? raw.content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => String(block.text))
          .join(' ')
      : ''
    gate.bypassed.push({
      id: id === '' ? `bypass-${Date.now()}-${gate.bypassed.length}` : id,
      from: 'bypass',
      text,
      at: Date.now(),
      managed: false,
    })
    if (gate.bypassed.length > 10) gate.bypassed.splice(0, gate.bypassed.length - 10)
    if (id !== '') gate.seen.add(id)
  })

  // 对外暴露：面板/其他插件读 `ctx.get('groupGate')`
  if (typeof (ctx as unknown as { provide?: unknown }).provide === 'function') {
    ;(ctx as unknown as { provide: (name: string, value: unknown) => () => void }).provide('groupGate', {
      status: (agentId: string) => statusOf(agentId),
      enqueue,
      limit: () => config.gate.limit,
      enabled: () => config.gate.enabled,
    })
  }

  /** 解析 group 名 -> 工具名列表（把模式展开成 knownNames 里实际存在的名字） */
  const expandGroup = (agentId: string, group: string): string[] => {
    const patterns = config.groups[group]
    if (!patterns) return []
    const agent = ctx.agents?.get?.(agentId)
    const known = agent ? ctx.tools.view(agent).knownNames : new Set<string>()
    const out: string[] = []
    for (const name of known) {
      if (patterns.some((p) => matchesTool(name, p))) out.push(name)
    }
    return out
  }

  const knownOf = (agentId: string): Set<string> => {
    const agent = ctx.agents?.get?.(agentId)
    return agent ? ctx.tools.view(agent).knownNames : new Set<string>()
  }

  /**
   * 把一条条目展开成具体工具名：精确名 / `prefix*` / `prefix_` / `@scope/` / `group:xxx`。
   * 前缀与分组都按「该 agent 已知的工具名」展开，所以写 `dsh_browser_` 能一次命中整组浏览器工具。
   */
  const expandEntries = (agentId: string, entries: Iterable<string>, known: Set<string>): string[] => {
    const out: string[] = []
    for (const entry of entries) {
      if (entry.startsWith('group:')) {
        out.push(...expandGroup(agentId, entry.slice(6)))
      } else if (entry.endsWith('*') || entry.endsWith('_') || entry.startsWith('@')) {
        for (const name of known) if (matchesTool(name, entry)) out.push(name)
      } else {
        out.push(entry)
      }
    }
    return out
  }

  /**
   * 编译一个 agent 当前的放行集合。
   *
   * 优先级：**禁止**（config.defaultDeny / policyDeny / denied / turnDenied）
   *       > **允许**（coreTools / defaultAllow / policyAllow / extra / turnExtra）。
   * 禁止用模式串匹配，所以 `off` 一次就能关掉一组同前缀的工具。
   */
  const compile = (agentId: string, state: AgentState): string[] => {
    const known = knownOf(agentId)
    const allow = new Set<string>(config.coreTools ?? [])
    const allowEntries = new Set<string>([
      ...(config.defaultAllow ?? []),
      ...state.policyAllow,
      ...state.extra,
      ...state.turnExtra,
    ])
    for (const name of expandEntries(agentId, allowEntries, known)) allow.add(name)
    const denyPatterns = [
      ...(config.defaultDeny ?? []),
      ...state.policyDeny,
      ...state.denied,
      ...state.turnDenied,
    ]
    for (const name of [...allow]) {
      if (denyPatterns.some((pattern) => matchesTool(name, pattern))) allow.delete(name)
    }
    return [...allow].sort()
  }

  /** 对一个 agent 应用（或更新）restrict */
  const applyTo = (agentId: string): void => {
    const state = states.get(agentId)
    if (!state) return
    const allow = compile(agentId, state)
    const signature = allow.join('\u0000')
    if (state.applied === signature) return
    state.dispose?.()
    state.dispose = undefined
    const agent = ctx.agents?.get?.(agentId)
    if (!agent) return
    try {
      state.dispose = agent.ctx.tools.restrict({ allow })
      state.applied = signature
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-tool-toggle] restrict failed for ${agentId}: ${String(error)}`)
    }
  }

  const stateOf = (agentId: string): AgentState => {
    let state = states.get(agentId)
    if (!state) {
      state = {
        extra: new Set<string>(),
        denied: new Set<string>(),
        policyAllow: new Set<string>(),
        policyDeny: new Set<string>(),
        turnExtra: new Set<string>(),
        turnDenied: new Set<string>(),
        turns: 0,
      }
      states.set(agentId, state)
    }
    return state
  }

  /**
   * 一轮结束：把**临时打开/临时禁止**回收，下一轮回到会话默认。
   *
   * 这是 `tool_permission`「每轮默认工具」的实现点：临时操作只活一轮，
   * 不需要谁记得手动关回去，也不会把上一轮的放行带到下一轮。
   */
  const endTurnScope = (agentId: string): void => {
    const state = states.get(agentId)
    if (!state || config.turnScoped === false) return
    state.turns += 1
    if (state.turnExtra.size === 0 && state.turnDenied.size === 0) return
    state.turnExtra.clear()
    state.turnDenied.clear()
    applyTo(agentId)
  }

  // ── 新建 agent 时立刻收窄，别等第一轮把全量 schema 发出去 ──
  ctx.on('agent/created', ({ agent }: { agent: { id: string } }) => {
    if (!agent) return
    stateOf(agent.id)
    applyTo(agent.id)
  })

  ctx.on('agent/disposed', ({ agent }: { agent: { id: string } }) => {
    const state = agent && states.get(agent.id)
    state?.dispose?.()
    if (agent) states.delete(agent.id)
    // 门禁清理：清队列、清回执、释放定时器，避免泄漏
    if (agent) {
      const gate = gates.get(agent.id)
      if (gate) {
        if (gate.timer) clearTimeout(gate.timer)
        gate.timer = undefined
        gate.queue.length = 0
        gate.receipts.length = 0
        gate.bypassed.length = 0
        gate.seen.clear()
        gate.current = undefined
        gates.delete(agent.id)
      }
    }
  })

  // ── 模型侧的工具权限工具（两个名字指向同一实现：tool_permission 为主，tool_toggle 兼容旧调用） ──
  const permissionTool = {
    name: 'tool_permission',
    description:
      'Manage which tools are exposed in THIS DSH session, per turn. Tools outside the allow set are removed from the request schema, so hiding them cuts context tokens. `action:"list"` shows visible/hidden tools, the default policy and available groups. `action:"on"`/`"off"` with `names` (exact names or `prefix_`/`prefix*` patterns) or `group` opens/closes tools; `scope:"turn"` (default) applies to the CURRENT turn only and is reclaimed at turn end, `scope:"session"` persists until `reset`. `action:"policy"` sets the standing per-turn defaults with `allow`/`deny` (patterns, deny wins); `action:"reset"` clears all session overrides and turn overrides.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'on', 'off', 'policy', 'reset'] },
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'Exact tool names or patterns (`dsh_browser_`, `agent_teams*`) to open or close.',
      },
      group: { type: 'string', description: 'Bundle name from config.groups.' },
      scope: {
        type: 'string',
        enum: ['turn', 'session'],
        description: 'turn = only the current round (default), session = until reset.',
      },
      allow: {
        type: 'array',
        items: { type: 'string' },
        description: 'With action:"policy": standing per-turn allow patterns.',
      },
      deny: {
        type: 'array',
        items: { type: 'string' },
        description: 'With action:"policy": standing per-turn deny patterns (wins over allow).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        // JSON Schema 的 required 只属于 object（列出必需的属性名）；
        // 挂在 array 属性上会被宿主校验器拒绝：
        // 'schema.properties.visible.required is not supported on type "array"'
        required: ['visible', 'hidden', 'groups'],
        properties: {
          visible: { type: 'array', items: { type: 'string' } },
          hidden: { type: 'array', items: { type: 'string' } },
          groups: { type: 'array', items: { type: 'string' } },
          gate: {
            type: 'object',
            additionalProperties: false,
            required: ['enabled', 'limit', 'current', 'currentText', 'queued', 'length'],
            properties: {
              enabled: { type: 'boolean' },
              limit: { type: 'number' },
              current: { type: ['string', 'null'] },
              currentText: { type: ['string', 'null'] },
              length: { type: 'number' },
              queued: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'from', 'text', 'at'],
                  properties: {
                    id: { type: 'string' },
                    from: { type: 'string' },
                    text: { type: 'string' },
                    at: { type: 'number' },
                  },
                },
              },
              bypassed: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'text', 'at'],
                  properties: {
                    id: { type: 'string' },
                    text: { type: 'string' },
                    at: { type: 'number' },
                  },
                },
              },
            },
          },
          turn: {
            type: 'object',
            additionalProperties: false,
            required: ['number', 'opened', 'closed', 'scoped'],
            properties: {
              number: { type: 'number' },
              opened: { type: 'array', items: { type: 'string' } },
              closed: { type: 'array', items: { type: 'string' } },
              scoped: { type: 'boolean' },
            },
          },
          policy: {
            type: 'object',
            additionalProperties: false,
            required: ['allow', 'deny', 'sessionOpened', 'sessionClosed'],
            properties: {
              allow: { type: 'array', items: { type: 'string' } },
              deny: { type: 'array', items: { type: 'string' } },
              sessionOpened: { type: 'array', items: { type: 'string' } },
              sessionClosed: { type: 'array', items: { type: 'string' } },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (
        _args: unknown,
        value: {
          visible: string[]
          hidden: string[]
          groups: string[]
          gate?: {
            enabled: boolean
            limit: number
            current: string | null
            currentText: string | null
            length: number
            queued: Array<{ id: string; from: string; text: string }>
            bypassed: Array<{ id: string; text: string; at: number }>
          }
          turn?: { number: number; opened: string[]; closed: string[]; scoped: boolean }
          policy?: { allow: string[]; deny: string[]; sessionOpened: string[]; sessionClosed: string[] }
          note?: string
        },
      ) => [
        {
          type: 'text',
          text: [
            `visible (${value.visible.length}): ${value.visible.join(', ') || '(none)'}`,
            `hidden (${value.hidden.length}): ${value.hidden.join(', ') || '(none)'}`,
            value.policy === undefined
              ? ''
              : `默认策略: 允许[${value.policy.allow.join(', ') || '(无)'}] 禁止[${value.policy.deny.join(', ') || '(无)'}] · 会话追加[${value.policy.sessionOpened.join(', ') || '(无)'}] 会话禁止[${value.policy.sessionClosed.join(', ') || '(无)'}]`,
            value.turn === undefined
              ? ''
              : `第 ${value.turn.number} 轮已结束 · 本轮临时打开[${value.turn.opened.join(', ') || '(无)'}] 本轮临时禁止[${value.turn.closed.join(', ') || '(无)'}] · 每轮回收=${value.turn.scoped ? 'on' : 'off'}`,
            `groups: ${value.groups.join(', ')}`,
            value.gate === undefined
              ? ''
              : [
                  `群消息门禁: ${value.gate.enabled ? 'on' : 'off'}  上限 ${value.gate.limit}  排队 ${value.gate.length}`,
                  `处理中: ${value.gate.current === null ? '(无)' : `${value.gate.current} ${value.gate.currentText ?? ''}`}`,
                  ...value.gate.queued.map((item, index) => `  ${index + 1}. ${item.from}: ${item.text}`),
                  ...(value.gate.bypassed.length === 0
                    ? []
                    : ['旁路（未走门禁，仅观测）:', ...value.gate.bypassed.map((item) => `  - ${item.text || item.id}`)]),
                ].join('\n'),
            value.note ?? '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
    async execute(
      args: {
        action: string
        names?: string[]
        group?: string
        scope?: string
        allow?: string[]
        deny?: string[]
      },
      exec: ToolExec,
    ) {
      const agentId = exec.agent?.id
      if (!agentId) throw new Error('tool_permission requires an agent-scoped context')
      const state = stateOf(agentId)
      /** turn（默认）= 只活本轮；session = 活到 reset */
      const scope: 'turn' | 'session' = args.scope === 'session' ? 'session' : 'turn'

      if (args.action === 'on' || args.action === 'off') {
        const targets: string[] = []
        if (args.names?.length) targets.push(...args.names)
        if (args.group) targets.push(`group:${args.group}`)
        if (targets.length === 0) throw new Error('provide `names` and/or `group`')
        const bucket =
          args.action === 'on'
            ? scope === 'session'
              ? state.extra
              : state.turnExtra
            : scope === 'session'
              ? state.denied
              : state.turnDenied
        for (const t of targets) bucket.add(t)
        applyTo(agentId)
      } else if (args.action === 'policy') {
        const allow = args.allow ?? []
        const deny = args.deny ?? []
        if (allow.length === 0 && deny.length === 0) throw new Error('policy needs `allow` and/or `deny`')
        for (const p of allow) state.policyAllow.add(p)
        for (const p of deny) state.policyDeny.add(p)
        applyTo(agentId)
      } else if (args.action === 'reset') {
        state.extra.clear()
        state.denied.clear()
        state.policyAllow.clear()
        state.policyDeny.clear()
        state.turnExtra.clear()
        state.turnDenied.clear()
        applyTo(agentId)
      }

      const agent = ctx.agents?.get?.(agentId)
      const view = agent ? ctx.tools.view(agent) : undefined
      const known = view ? [...view.knownNames].sort() : []
      const visible = view ? [...view.visible.keys()].filter((n) => n !== 'run_code').sort() : []
      const hidden = known.filter((n) => !visible.includes(n) && n !== 'run_code')
      const gate = config.gate.showInUi ? statusOf(agentId) : undefined
      return {
        visible,
        hidden,
        groups: Object.keys(config.groups),
        turn: {
          number: state.turns,
          opened: [...state.turnExtra].sort(),
          closed: [...state.turnDenied].sort(),
          scoped: config.turnScoped !== false,
        },
        policy: {
          allow: [...(config.defaultAllow ?? []), ...state.policyAllow].sort(),
          deny: [...(config.defaultDeny ?? []), ...state.policyDeny].sort(),
          sessionOpened: [...state.extra].sort(),
          sessionClosed: [...state.denied].sort(),
        },
        ...(gate === undefined ? {} : { gate }),
        note: `core=${config.coreTools.length} · 本轮 开${state.turnExtra.size}/关${state.turnDenied.size} · 会话 开${state.extra.size}/关${state.denied.size} · policy 允${state.policyAllow.size}/禁${state.policyDeny.size}${
          gate === undefined
            ? ''
            : ` · gate=${gate.enabled ? 'on' : 'off'} 处理中=${gate.current ? 1 : 0} 排队=${gate.length}/${gate.limit}`
        }`,
      }
    },
  }

  // tool_permission 是主名（每轮默认工具权限）；tool_toggle 保留给旧文档与旧的调用方
  ctx.tools.register(permissionTool as never)
  ctx.tools.register({
    ...permissionTool,
    name: 'tool_toggle',
    description:
      'Alias of tool_permission. View or change which tools are exposed in THIS session: `action:"list"`; `action:"on"`/`"off"` with names/group — `scope:"turn"` (default) lasts only the current turn, `scope:"session"` until reset; `action:"policy"` for standing defaults; `action:"reset"` clears everything.',
  } as never)

  ctx.logger?.info?.(
    `[dsh-tool-toggle] active — core=${config.coreTools.length} groups=${Object.keys(config.groups).length} per-turn=${config.turnScoped ? 'on' : 'off'}`,
  )
}
