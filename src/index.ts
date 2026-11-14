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
})

export interface PluginConfig {
  enabled: boolean
  coreTools: string[]
  groups: Record<string, string[]>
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
  /** 为空 = 用 coreTools 默认集合；非空 = 显式集合 */
  extra: Set<string>
  /** 当前生效的 restrict disposer */
  dispose?: () => void
  /** 上次编译出的 allow 集合（变了才重建，避免无谓的 tools/change 抖动） */
  applied?: string
}

const MATCH_PREFIX = (): boolean => true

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

  const compile = (agentId: string, state: AgentState): string[] => {
    const allow = new Set<string>(config.coreTools)
    for (const name of state.extra) allow.add(name)
    // 展开 extra 里可能存的分组标记，例如 "group:rea"
    for (const entry of state.extra) {
      if (!entry.startsWith('group:')) continue
      allow.delete(entry)
      for (const n of expandGroup(agentId, entry.slice(6))) allow.add(n)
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
      state = { extra: new Set<string>() }
      states.set(agentId, state)
    }
    return state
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
  })

  // ── 模型侧的开关工具 ──
  ctx.tools.register({
    name: 'tool_toggle',
    description:
      'View or change which tools are exposed in THIS session. Hidden tools are removed from the request schema to save context tokens. `action:"list"` shows current visibility and available groups; `action:"on"`/`"off"` takes `names` (exact tool names) or `group` (a bundle such as rea, browser, teams, mcp, subagent, web, media, memory, office).',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'on', 'off', 'reset'] },
      names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names to enable or disable.' },
      group: { type: 'string', description: 'Bundle name from config.groups.' },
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
          note: { type: 'string' },
        },
      },
      render: (_args: unknown, value: { visible: string[]; hidden: string[]; groups: string[]; note?: string }) => [
        {
          type: 'text',
          text: [
            `visible (${value.visible.length}): ${value.visible.join(', ') || '(none)'}`,
            `hidden (${value.hidden.length}): ${value.hidden.join(', ') || '(none)'}`,
            `groups: ${value.groups.join(', ')}`,
            value.note ?? '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
    async execute(args: { action: string; names?: string[]; group?: string }, exec: ToolExec) {
      const agentId = exec.agent?.id
      if (!agentId) throw new Error('tool_toggle requires an agent-scoped context')
      const state = stateOf(agentId)

      if (args.action === 'on' || args.action === 'off') {
        const targets: string[] = []
        if (args.names?.length) targets.push(...args.names)
        if (args.group) targets.push(`group:${args.group}`)
        if (targets.length === 0) throw new Error('provide `names` and/or `group`')
        for (const t of targets) {
          if (args.action === 'on') state.extra.add(t)
          else state.extra.delete(t)
        }
        applyTo(agentId)
      } else if (args.action === 'reset') {
        state.extra.clear()
        applyTo(agentId)
      }

      const agent = ctx.agents?.get?.(agentId)
      const known = agent ? [...ctx.tools.view(agent).knownNames].sort() : []
      const visible = agent ? [...ctx.tools.view(agent).visible.keys()].filter((n) => n !== 'run_code').sort() : []
      const hidden = known.filter((n) => !visible.includes(n) && n !== 'run_code')
      return {
        visible,
        hidden,
        groups: Object.keys(config.groups),
        note: `core=${config.coreTools.length} extra=${state.extra.size}`,
      }
    },
  } as never)

  ctx.logger?.info?.(
    `[dsh-tool-toggle] active — core=${config.coreTools.length} groups=${Object.keys(config.groups).length}`,
  )
}
