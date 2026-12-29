// 工具图（load-time 系统提示词段）验收：模型一加载就要知道的信息全在段里——
// 有哪些工具（分组）、依赖、怎么申请、什么情况下被关闭、人用的常驻插件。
// 动态现状（本轮开/关）不在图里——那是 tool_permission action:"list" 的活。
import { renderToolGraph } from '../lib/graph.js'
import { readFileSync } from 'node:fs'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// 宿主 systemPrompt.section 契约要求 order 为有限数；缺 order 会抛 TypeError 并被 load 的 catch 吞掉，
// 导致工具图段从未进入系统提示词（tool_permission 里的「见系统提示词中的『## 工具图』段」成为空指针）。
for (const rel of ['../src/index.ts', '../lib/index.js']) {
  const code = readFileSync(new URL(rel, import.meta.url), 'utf8')
  const m = code.match(/systemPrompt\?\.section\(\{([\s\S]*?)\}\)/)
  check(`${rel} 工具图段带有限 order`, !!m && /order:\s*\d+(?:\.\d+)?\b/.test(m[1]))
}

const base = {
  groups: { rea: ['rea-mcp'], browser: ['dsh_browser_'], subagent: ['subagent', 'send_message'] },
  selfTools: ['tool_permission', 'tool_toggle'],
  coreTools: [],
  cleanup: { enabled: true, lookbackTurns: 5, dropThreshold: 0.5, protectCore: false, coreGrace: 0.5, protect: ['ops_'] },
  dependencies: [{ from: 'send_message', to: 'subagent' }],
  humanPlugins: ['@lidaxi/prompt-enhance（提示词增强）', 'dsh-help-me-to-ask（提问引导）'],
  turnScoped: true,
}

const g = renderToolGraph(base)

// PTC 静态调用方法：四个程序绑定工具与层注册工具的入口、状态和结果口径。
for (const name of ['read', 'edit', 'skill', 'todo_write']) {
  check(`PTC 静态说明含 ${name}`, g.includes(`tools.${name}`))
}
check('PTC 调用入口是 await tools.<name>(args)', g.includes('await tools.<工具名>(参数对象)') && g.includes('const r = await tools.read'))
check('PTC 层注册工具走同一入口且仍可开关', g.includes('tool_permission 只管理层注册工具') && g.includes('层注册工具在同一程序内用同一入口调用'))
check('dev 工具走工具层注册而非程序绑定', g.includes('dsh-super-injector') && g.includes('ctx.tools.register') && g.includes('不是 PTC 程序内绑定'))
check('dev 工具默认常驻且可显式管理，说明实际注册前提与动态状态', g.includes('受本插件的开关管理') && g.includes('宿主把工具注册在可 restrict 的工具层后') && g.includes('不会因零调用被自动清理') && g.includes('仍可显式 off/deny') && g.includes('不能据此断言它们在加载时都存在或本轮在场'))
check('dev 工具在 PTC 内同样经 run_code 绑定调用', g.includes('同样用本次 `run_code` 的 `tools.<工具名>(参数对象)` 调用') && g.includes('不另走电脑工具入口'))
check('只点名 dev 系列，不虚构逐个工具清单或自开关身份', g.includes('`dev_*` 工具') && !g.includes('tools.dev_inject_plugin') && g.includes('不是本插件自带的开关工具'))

check('动态绑定、状态和结果须实查', g.includes('是静态说明') && g.includes('不含该会话此刻的绑定表、开关状态或调用结果') && g.includes('action:"list"'))



check('常驻开关工具在图里', g.includes('常驻：tool_permission / tool_toggle'))
check('分组清单在图里（申请入口）', g.includes('rea: rea-mcp') && g.includes('browser: dsh_browser_'))
check('核心集为空时标「自适应」而不是编名字', g.includes('核心集（自适应'))
check('依赖关系渲染 from→to', g.includes('send_message → subagent'))
check('怎么申请工具段存在', g.includes('### 怎么申请工具') && g.includes('action:"on"'))
check('临时开关的回收口径（turnScoped）写进图', g.includes('turnScoped=true'))
check('查看现状入口（list 的五个字段）', g.includes('action:"list"') && g.includes('visible') && g.includes('released') && g.includes('expiring'))
check('关闭规则段存在（自动清理参数原样）', g.includes('### 什么情况下工具会被关闭') && g.includes('lookback=5') && g.includes('阈值=0.5'))
check('core 宽松口径（coreGrace）写进图', g.includes('coreGrace=0.5'))
check('protect 名单渲染为永不自动关闭', g.includes('永不自动关闭（protect/pin）: ops_'))
check('deny 永远赢写进图', g.includes('deny 永远赢'))
check('人用的常驻插件（提示词增强/提问引导）标为不关', g.includes('常驻开启（人用的') && g.includes('提示词增强') && g.includes('提问引导'))

// cleanup.enabled=false → 不渲染自动清理行，改渲染「已关闭」说明
const off = renderToolGraph({ ...base, ptcNote: false, cleanup: { ...base.cleanup, enabled: false } })
check('ptcNote:false 不输出绑定指引', !off.includes('### 程序绑定平面（PTC）') && !off.includes('tools.read') && !off.includes('调用格式'))
check('ptcNote:false 同时不输出 dev 工具说明', !off.includes('dsh-super-injector') && !off.includes('ctx.tools.register'))
check('cleanup.enabled=false → 明示自动清理已关闭', off.includes('自动清理已关闭') && !off.includes('每轮请求前自动清理'))

// coreTools 显式 → 渲染名字而不是自适应
const withCore = renderToolGraph({ ...base, coreTools: ['read', 'edit'] })
check('显式 coreTools 渲染名字', withCore.includes('核心集（默认在场）: read, edit'))

// 无依赖无 protect → 不出现空段
const bare = renderToolGraph({ ...base, dependencies: [], cleanup: { ...base.cleanup, protect: [] } })
check('无依赖时按分组口径说明同进同出', bare.includes('同组工具同进同出'))
check('无 protect 时不渲染空名单段', !bare.includes('protect/pin）: '))

// humanPlugins 可配（去掉后不渲染该段）
const noHuman = renderToolGraph({ ...base, humanPlugins: [] })
check('humanPlugins 清空 → 不渲染常驻段', !noHuman.includes('常驻开启（人用的'))

// 上下文管理工具段（v0.9.1）：常驻在场、不归开关管
const withCtx = renderToolGraph({ ...base, contextTools: ['compress', 'decompress', 'search_context', 'acp_status'] })
check('上下文管理工具单独成段', withCtx.includes('### 上下文管理工具（常驻在场，不归开关管）：compress / decompress / search_context / acp_status'))
check('上下文管理工具段注明不受开关管', withCtx.includes('永远在场'))
check('未配置 contextTools → 不渲染该段', !g.includes('上下文管理工具'))


let pass = 0
for (const r of results) { if (r.ok) pass++ }
console.log(`${pass}/${results.length} 通过`)
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name} ${r.extra}`)
process.exit(pass === results.length ? 0 : 1)
