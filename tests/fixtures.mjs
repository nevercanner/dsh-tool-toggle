#!/usr/bin/env node
/**
 * 阶段一/二共用的 fixture 定义（单一事实来源）。
 *
 * 20 个工具、固定 5 轮对话脚本，其中 12 个工具从头到尾没被调用。
 * 阶段一用它量「死 schema 占多少 token」，阶段二用它断言「清理后 ≤5%」，
 * 两边必须在同一份数据上跑，否则数字没法对比。
 */

/** 描述与 parameters 都是 JSON Schema 风格，长度接近真实 schema */
export const TOOLS = [
  ['read', '读取文件内容，支持 offset/limit 分段读取与行号定位。'],
  ['write', '创建或整体替换一个 UTF-8 文本文件，覆盖前建议先读。'],
  ['edit', '对已有文件做局部字面量替换，避免整文件重写。'],
  ['ops_grep', '在仓库内按正则搜索文件内容，支持 glob 过滤与上下文行。'],
  ['ops_glob', '按路径模式查找文件，支持排除规则与排序。'],
  ['ops_bash', '在非登录 shell 里执行 Bash 命令，支持后台任务与退出码。'],
  ['todo_write', '记录并更新任务清单，用于多步工作的进度展示。'],
  ['working_directory', '读取或切换当前工作目录。'],
  ['skill', '加载一个技能包的完整指令，触发动作前必须先加载。'],
  ['ask_user_question', '向用户提一个确认或选择题，等待回答后继续。'],
  ['dsh_browser_open', '在内置浏览器里打开 URL，可选可见/后台呈现与会话隔离。'],
  ['dsh_browser_screenshot', '对当前页面截图，支持整页、缩放与本地保存。'],
  ['dsh_browser_code', '在浏览器 REPL 里执行 JS，批量驱动多个浏览器步骤。'],
  ['agent_teams_create', '创建一个多智能体团队，指定成员与依赖图。'],
  ['subagent', '把一个自包含的子任务交给独立子智能体执行。'],
  ['web_search', '联网检索当前信息，返回候选来源列表。'],
  ['web_fetch', '抓取指定 URL 的正文并解码为文本。'],
  ['present', '把已完成的文件声明为交付物，供用户单独打开。'],
  ['read_image', '读取 PNG/JPEG 图片并返回图像本身。'],
  ['hindsight_search', '在长期记忆库里检索历史结论与决策。'],
]

export const PARAMETERS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: '目标路径，相对会话工作目录' },
    query: { type: 'string', description: '查询或模式串' },
    limit: { type: 'number', description: '返回条数上限' },
    offset: { type: 'number', description: '起始偏移' },
  },
  required: ['path'],
  additionalProperties: false,
}

/** 5 轮对话脚本：每轮先有用户输入，再有 assistant 的 tool-call 块 */
export const TURNS = [
    {
    query: '先看一下这个仓库的结构，然后搜索 restrict 的实现位置',
    calls: ['read', 'ops_grep'],
  },
  {
    query: '把那几处代码贴出来，顺便跑一下测试看看现在是不是绿的',
    calls: ['ops_bash', 'read'],
  },
  {
    query: '改掉日志前缀，再确认一遍还有没有别的地方用了旧前缀',
    calls: ['edit', 'ops_grep'],
  },
  {
    query: '查一下 DSH 的 schemas() 是怎么投影的，最后把报告发我',
    calls: ['web_search', 'present'],
  },
  {
    query: '把待办记一下，用技能包核对一遍验收口径，再跑一次测试',
    calls: ['todo_write', 'skill', 'ops_bash'],
  },
]

/** 20 个工具的完整定义（name + description + parameters） */
export const FIXTURE_TOOLS = TOOLS.map(([name, description]) => ({ name, description, parameters: PARAMETERS }))

/** 被调用过的工具名（8 个） */
export const CALLED_NAMES = [...new Set(TURNS.flatMap((turn) => turn.calls))]
