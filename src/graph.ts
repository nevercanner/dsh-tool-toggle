/**
 * 工具图（load-time section）：模型一加载就要知道的「工具世界」全貌——
 * 有哪些工具、哪些互相有依赖、怎么申请、什么情况下会被关闭、常驻开启的是谁。
 *
 * 为什么做成系统提示词段而不是工具描述：工具描述只在模型「恰好调用开关工具」时才被读到；
 * 工具图是**每轮都在上下文里**的结构性知识，模型不用猜、不用先调一次 list 才敢用工具。
 * 动态部分（本轮开/关）不进图——那是 tool_permission action:"list" 的活，两者分工：
 * 图 = 静态结构，list = 动态现状。
 */

export interface GraphDependency {
  /** 依赖方（调用前必须先有对方在场） */
  from: string
  /** 被依赖方 */
  to: string
}

export interface ToolGraphOptions {
  /** 分组定义：group -> 工具名/模式列表 */
  groups: Record<string, string[]>
  /** 常驻开关工具（基础设施，永不放行关闭） */
  selfTools: readonly string[]
  /** 上下文管理工具（压缩链路基础设施，常驻放行；空 = 该安装无此平面） */
  contextTools: readonly string[]
  /** 显式核心集（空 = 自适应，图中如实标注而不是编一个名字） */
  coreTools: readonly string[]
  /** 清理配置（规则原样告诉模型，模型才知道「我为什么突然没了」） */
  cleanup: {
    enabled: boolean
    lookbackTurns: number
    dropThreshold: number
    protectCore: boolean
    coreGrace: number
    protect: readonly string[]
  }
  /** 显式依赖声明 */
  dependencies: readonly GraphDependency[]
  /** 人用的常驻插件（UI 插件，不注册模型工具，不受开关/清理影响） */
  humanPlugins: readonly string[]
  /** turnScoped：临时开关的回收口径 */
  turnScoped: boolean
  /** PTC 平面说明：true 时明示「程序内绑定工具不受本插件控制」（原生会话里该平面为空集，说明无副作用） */
  ptcNote?: boolean
}

/** 分组行：`group: a, b, c`（模式串原样展示——模型按它申请） */
function groupLines(groups: Record<string, string[]>): string[] {
  return Object.entries(groups).map(([group, members]) => `  ${group}: ${members.join(', ')}`)
}

export function renderToolGraph(o: ToolGraphOptions): string {
  const lines: string[] = []
  lines.push('## 工具图（dsh-tool-toggle）')
  lines.push('')
  lines.push('本会话的工具由 dsh-tool-toggle 管理：**可以开关、按轮自动清理**。两个开关工具永远在场：')
  lines.push(`  常驻：${o.selfTools.join(' / ')}（tool_permission=申请/查看，tool_toggle=同义别名）`)
  const contextTools = o.contextTools ?? []
  if (contextTools.length > 0) {
    lines.push('')
    lines.push(
      `### 上下文管理工具（常驻在场，不归开关管）：${contextTools.join(' / ')}`,
    )
    lines.push(
      '它们是压缩链路的基础设施（压缩/解压/检索/状态）：**永远在场**，显式 deny 也绕不过；隐藏它们会让压缩提醒发不出去。',
    )
  }
  lines.push('')
  lines.push('### 有哪些工具（分组）')
  lines.push('未列出的工具默认隐藏；按分组申请一次打开整组：')
  lines.push(...groupLines(o.groups))
  lines.push('')
  if (o.coreTools.length > 0) {
    lines.push(`### 核心集（默认在场）: ${o.coreTools.join(', ')}`)
    lines.push('')
  } else {
    lines.push('### 核心集（自适应：默认在场的是本安装形态实际存在的高频工具，用 tool_permission action:"list" 查）')
    lines.push('')
  }
  const deps = o.dependencies.filter((d) => d.from && d.to)
  if (deps.length > 0) {
    lines.push('### 依赖关系（from 调用前需 to 已在场）')
    for (const d of deps) lines.push(`  ${d.from} → ${d.to}`)
    lines.push('')
  }
  const grouped = Object.entries(o.groups).filter(([, m]) => m.length > 0)
  if (grouped.length > 0 && deps.length === 0) {
    lines.push('### 依赖关系（按分组：同组工具同进同出；跨组依赖用 tool_permission 逐个开）')
    lines.push('')
  }
  if (o.cleanup.protect.length > 0) {
    lines.push(`### 永不自动关闭（protect/pin）: ${o.cleanup.protect.join(', ')}`)
    lines.push('')
  }
  if (o.ptcNote !== false) {
    lines.push('### 程序绑定平面（PTC）：用 run_code 间接调用')
    lines.push('PTC 会话由 run_code 程序调用程序内绑定的核心工具（如 read/edit/skill/todo_write、pwsh 等；是否在场看本次 run_code 声明）。适配器不做重命名时沿用原名；仅以 run_code 提供的绑定为准。它们不进入 tools 服务，不受本插件开关/清理控制；tool_permission 只管理层注册工具（如 nebula、注入的插件工具）。')
    lines.push('调用格式：在 run_code 的程序里 `await tools.<工具名>(参数对象)`，例如 `const r = await tools.read({ ... });`。参数名、必填项、类型及返回结构看本次绑定声明；不要把 shell 命令直接当参数传给 read/edit，也不要把参数对象写成 JSON 字符串。层注册工具在同一程序内用同一入口调用。')
    lines.push('读改写：直接用 tools.read / tools.edit / tools.skill / tools.todo_write，不要绕去 shell 模拟文件读写或 skill 加载。先检查返回内容；需要后续步骤的数据就保存到 JS 变量，由程序末尾返回或打印有用的结果，不必把整段文件回传。工具拒绝、权限或运行错误须按返回/异常实际报告，未查证的结果不能称为已成功。')
    lines.push('开发工具：`dsh-super-injector` 的 `dev_*` 工具（不是本插件自带的开关工具）通过 `ctx.tools.register` 在工具层注册，不是 PTC 程序内绑定。它们受本插件的开关管理：默认 `defaultAllow` 与 `cleanup.protect` 都含 `dev_*`，宿主把工具注册在可 restrict 的工具层后，新会话无需先申请，也不会因零调用被自动清理（仍可显式 off/deny）。不能据此断言它们在加载时都存在或本轮在场；先看 `tool_permission action:"list"` 的 `visible`，缺失时查宿主注册与当前 profile，不要先等一轮或把工具名当成程序内绑定。PTC 中同样用本次 `run_code` 的 `tools.<工具名>(参数对象)` 调用，不另走电脑工具入口。')
    lines.push('限制：程序可用语法、沙箱、超时和子调用配额以 run_code 的声明为准；单次失败无需自动重试整段程序。超限时直接拆成多次较小的调用，把上一步需要的路径、行号等少量信息带入下一次。`cua_run_code` 是独立的电脑操作入口，不是四个核心工具的通称。')
    lines.push('提示词范围：本图在加载时生成，是静态说明，不含该会话此刻的绑定表、开关状态或调用结果；使用前对照 run_code 实际绑定，动态权限用 tool_permission action:"list" 查看。')
    lines.push('')
  }
  lines.push('### 怎么申请工具')
  lines.push('- 临时（默认只本轮有效，turnScoped=' + (o.turnScoped ? 'true' : 'false') + '）：tool_permission action:"on" names=[工具名或模式] 或 group=分组名；scope:"session" 可持久到 reset')
  lines.push('- 长期默认：tool_permission action:"policy" allow=[模式] / deny=[模式]（deny 优先于 allow）')
  lines.push('- 查看现状：tool_permission action:"list" → visible（本轮在场）/ hidden（被隐藏）/ released（本轮被清理卸掉）/ expiring（结果未回被临时禁）/ turn / policy')
  lines.push('')
  lines.push('### 什么情况下工具会被关闭')
  if (o.cleanup.enabled) {
    lines.push(
      `- 每轮请求前自动清理（不问模型）：相关度+时间衰减打分，低于阈值即卸 —— lookback=${o.cleanup.lookbackTurns} 轮窗口、阈值=${o.cleanup.dropThreshold}${o.cleanup.protectCore ? '（core 永久豁免）' : `×coreGrace=${o.cleanup.coreGrace}（core 宽松但不豁免）`}`,
    )
    lines.push('- 清理只在「本轮没有相关调用」时动手；core/pin/pending 在用一律豁免')
    lines.push('- 结果迟迟未回的调用由 expiry 临时禁止（默认 stableTurns=2 轮内稳定在用不受影响），与清理分开报')
  } else {
    lines.push('- 自动清理已关闭（cleanup.enabled=false）：工具只会被显式 deny 或模型自己关掉')
  }
  lines.push('- deny 永远赢：defaultDeny / policy deny / 本轮 deny 命中即隐藏，优先级高于一切允许')
  lines.push('')
  if (o.humanPlugins.length > 0) {
    lines.push('### 常驻开启（人用的，不归工具开关管）')
    for (const p of o.humanPlugins) lines.push(`  ${p} —— UI 插件，只给人用，不注册模型工具，不受开关/清理影响`)
    lines.push('')
  }
  return lines.join('\n')
}
