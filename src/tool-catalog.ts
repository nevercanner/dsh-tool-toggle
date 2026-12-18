/**
 * 声明式工具目录与启发式元数据：主程序不再内联任何工具名字面量列表。
 *
 * 这里保留的是「内置/历史宿主工具」的静态提示（默认分组、核心候选、自动补的优先级），
 * 运行时的注册、注销、查询、枚举、顺序与 token/决策口径全部由 ToolRegistry 承担。
 * 新增工具不需要改这里：插件通过 registerTool() 带上自己的角色/优先级即可。
 */

/** 工具角色：基础设施、核心、自动补候选等。 */
export type ToolRole = 'self' | 'context' | 'core' | 'autopick' | 'autopick-exclude';

/** 一条工具元数据提示：只描述提示，不替代运行时注册表。 */
export type ToolTrait = {
  /** 是否作为默认核心集候选。 */
  core?: boolean;
  /** 是否参与默认核心集落空时的自动补。 */
  autopick?: boolean;
  /** 自动补时是否明确不选。 */
  autopickExclude?: boolean;
  /** 自动补优先级，小的优先；同优先级按注册表顺序。 */
  autopickPriority?: number;
  /** 预设角色；运行时可叠加。 */
  roles?: ToolRole[];
};

/** 插件自带的开关工具：不代表用户业务能力，不进 diagnostics 的分母。 */
export const SELF_TOOLS: readonly string[] = ['tool_permission', 'tool_toggle'];

/**
 * 上下文管理工具（billion-context 等代理注册）：压缩/解压/检索/状态查询链路的基础设施。
 * 与 SELF_TOOLS 同级处理：永远放行、不进清理候选、不进死 schema 分母。
 */
export const DEFAULT_CONTEXT_TOOLS: readonly string[] = [
  'compress',
  'decompress',
  'search_context',
  'acp_status',
];

/** 默认分组定义：group -> 工具名列表（tool_toggle 打开一组 = 放行这组）。 */
export const DEFAULT_GROUPS: Record<string, string[]> = {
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
};

/** 默认核心工具候选：coreTools 留空时，从注册表里按这些角色挑本安装形态实际存在的。 */
export const DEFAULT_CORE_CANDIDATES: readonly string[] = ['read', 'edit', 'todo_write', 'skill'];

/** 默认核心集落空时，按优先级自动补的“基础工具”精确名。 */
export const DEFAULT_BASIC_TOOL_EXACT: readonly string[] = ['read', 'edit', 'pwsh', 'bash', 'todo_write', 'skill'];

/** 其次按前缀补的“工作工具”：插件生态里真正能干活的那批；顺序即优先级。 */
export const DEFAULT_BASIC_TOOL_PREFIX: readonly string[] = ['ops_', 'dev_', 'agent_teams_', 'dsh_bus_', 'pipeline_', 'team_task_', 'file_', 'fs_'];

/** 自动补时永不挑选的精确名。 */
export const DEFAULT_AUTOPICK_EXCLUDE_EXACT: readonly string[] = ['weather'];

/** 自动补时永不挑选的前缀。 */
export const DEFAULT_AUTOPICK_EXCLUDE_PREFIX: readonly string[] = ['acp_', 'dsh_browser_'];

/** 自动补核心集最多挑几个。 */
export const DEFAULT_AUTOPICK_LIMIT = 4;

/** own-layer 前缀表（与 dashboard own-layer 分类同源口径，单点定义）。 */
export const DEFAULT_OWN_LAYER_PREFIXES: readonly string[] = ['ops_', 'dev_', 'agent_teams_', 'dsh_bus_', 'pipeline_', 'team_task_', 'file_', 'fs_'];

/** 自动补时按前缀匹配的工作工具前缀集合（顺序即优先级）。 */
export const BASIC_TOOL_PREFIX_SET: ReadonlySet<string> = new Set(DEFAULT_BASIC_TOOL_PREFIX);

/** 自动补时永不挑选的前缀集合。 */
export const AUTOPICK_EXCLUDE_PREFIX_SET: ReadonlySet<string> = new Set(DEFAULT_AUTOPICK_EXCLUDE_PREFIX);

/** 自动补时永不挑选的精确名集合。 */
export const AUTOPICK_EXCLUDE_EXACT_SET: ReadonlySet<string> = new Set(DEFAULT_AUTOPICK_EXCLUDE_EXACT);

/** 内置宿主工具的静态启发式元数据；动态注册工具可携带同形元数据，无需改本表。 */
export const BUILTIN_TOOL_METADATA: Readonly<Record<string, ToolTrait>> = {
  read: { core: true, autopick: true, autopickPriority: 1, roles: ['core', 'autopick'] },
  edit: { core: true, autopick: true, autopickPriority: 2, roles: ['core', 'autopick'] },
  todo_write: { core: true, autopick: true, autopickPriority: 5, roles: ['core', 'autopick'] },
  skill: { core: true, autopick: true, autopickPriority: 6, roles: ['core', 'autopick'] },
  pwsh: { autopick: true, autopickPriority: 3, roles: ['autopick'] },
  bash: { autopick: true, autopickPriority: 4, roles: ['autopick'] },
  ops_bash: { autopick: true, autopickPriority: 7, roles: ['autopick'] },
  ops_grep: { autopick: true, autopickPriority: 8, roles: ['autopick'] },
  ops_glob: { autopick: true, autopickPriority: 9, roles: ['autopick'] },
  weather: { autopickExclude: true, roles: ['autopick-exclude'] },
};

/** 把内置元数据和动态元数据合并成一条。 */
export function mergeToolTrait(name: string, dynamic: ToolTrait | undefined): ToolTrait {
  const base = BUILTIN_TOOL_METADATA[name];
  if (!base) return dynamic ?? {};
  return {
    core: base.core ?? dynamic?.core,
    autopick: base.autopick ?? dynamic?.autopick,
    autopickExclude: base.autopickExclude ?? dynamic?.autopickExclude,
    autopickPriority: base.autopickPriority ?? dynamic?.autopickPriority,
    roles: [...new Set([...(base.roles ?? []), ...(dynamic?.roles ?? [])])],
  };
}
