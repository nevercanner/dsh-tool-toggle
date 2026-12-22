# dsh-tool-toggle（`tool_permission`）

DSH 会话内的**工具权限开关**：默认只暴露核心工具与开发工具 `dev_*`，其余按需打开——被隐藏的工具直接从请求 schema 里移除，省掉每轮的 schema token。

v0.2.0 起这层开关有了「每轮默认」语义：可以让某轮**临时**打开/禁止工具，轮末自动回收，不需要谁记得手动关回去。

## 两种作用域

| 作用域 | 声明方式 | 生命周期 |
| --- | --- | --- |
| 本轮（默认） | `scope:"turn"` | 只对这一轮生效，`agent/turn-stopping` / `status=idle` 时回收 |
| 会话 | `scope:"session"` | 一直生效，直到 `action:"reset"` |

再加一层**会话默认策略**（`action:"policy"`）：`allow` / `deny` 里写工具名或前缀模式，每轮开局都按它算，无需重复声明。优先级：**禁止 > 允许 > 核心工具**。

## 工具图（模型一加载就看到的工具世界）

插件在**系统提示词**里注入一段「工具图」：模型不用先调一次 list 才知道有什么工具、怎么申请、什么情况会被关。段里包含：

- **有哪些工具**：全部分组（group → 工具名/模式），未列出的默认隐藏；
- **依赖关系**：显式 `graph.dependencies`（from 调用前需 to 已在场）；没配依赖时按分组口径说明「同组同进同出」；
- **怎么申请**：`tool_permission action:"on" names=[...] / group=分组`（临时）或 `action:"policy"`（长期默认，deny 优先）；
- **什么情况下会被关闭**：自动清理的规则原样写进图（lookback 窗口、阈值、coreGrace、protect 豁免、expiry 临时禁），模型看到工具消失时知道为什么；
- **常驻开启（人用的）**：提示词增强（`@lidaxi/prompt-enhance`）与提问引导（`dsh-help-me-to-ask`）是 UI 插件，只给人用、不注册模型工具，不受开关/清理影响——在图中标注为常驻；
- **查看现状**：动态部分（本轮 visible/hidden/released/expiring）走 `tool_permission action:"list"`，图只承载静态结构。

配置（`graph`）：`enabled`（总开关）、`dependencies`（显式依赖）、`humanPlugins`（人用的常驻插件名单，默认两个）。

## 开发工具 `dev_*` 默认常驻（新会话先读）

`dsh-super-injector` 注入的 `dev_*` 是普通宿主工具，不是本插件的自开关，也不是 PTC 程序内绑定。0.10.2 起默认策略是 **`defaultAllow: ["dev_*"]` + `cleanup.protect: ["dev_*"]`**：

- `defaultAllow` 把已注册的 `dev_*` 展开成真实工具名放进初始 allow；新接入的工具触发 `tools/change` 后也会自动补入，无需等模型先申请；
- `cleanup.protect`（pinned）让零调用的 `dev_*` 永不进入 `forceDenied`，普通打分、`source-prior`、`transient-source` 都不能自动卸掉它们；`released` 不再出现无故消失的 dev 工具；
- 它们仍然**可以被显式关闭**（`tool_permission action:"off"`、`defaultDeny` / policy deny）——这与 `tool_permission` / `tool_toggle`、上下文管理工具的强制常驻不同。需要完全回到旧的可清理行为，同时显式配置 `defaultAllow: []` 与 `cleanup.protect: []`。

安装且宿主注册了这些工具时，默认每一轮都会为它们付 schema token；这是为了开发会话不再出现「重启/新会话后 dev 工具自动消失」的取舍。没有注册 `dev_*` 的安装形态不会被注入虚构的工具名。

### 星云记忆工具 `nebula` 默认常驻（0.10.3 起）

`nebula`（由 `dsh-memory` 注册的星云记忆台账）同样是「会被 cleanup 打分装卸的高频继承工具」：新会话里它一次都没被调用过，普通清理会把它当死 schema 写进 `forceDenied` 并从请求工具面移除，模型于是反复找工具（tool-hunting 循环）。

0.10.3 起默认策略是 **`defaultAllow: ["dev_*", "nebula"]` + `cleanup.protect: ["dev_*", "nebula"]`**：

- `defaultAllow` 让已注册的 `nebula` 在初始请求即进入 allow，不需要模型先申请；
- `cleanup.protect`（pinned）让它不被普通打分、`source-prior`、`transient-source` 三条判死支路卸掉；
- 仍可显式关闭（`tool_permission action:"off"`、`defaultDeny` / policy deny）；要回到旧行为，把 `defaultAllow` 与 `cleanup.protect` 同时设为 `[]`。

### 给新会话的提示词（可直接复制）

```text
本会话装有 dsh-super-injector。它的 dev_* 工具（如 dev_plugin_status、dev_injected_list、
dev_inject_plugin、dev_uninject_plugin、dev_self_test）是宿主工具层的普通工具，默认由
dsh-tool-toggle 常驻：defaultAllow 与 cleanup.protect 都包含 dev_*，新会话无需先申请，
也不会因为尚未调用而被自动清理（released 里不应出现它们）。

先直接查看你本轮真实可用的工具定义；需要确认开关状态时，用普通工具调用
tool_permission {"action":"list"}：visible 是本轮实际可见，hidden 是已注册但被隐藏，
released 是清理强制卸载，policy 是默认策略。不要把 cua_run_code 程序内的 tools 对象
当作完整工具面来判定 dev_* 不存在；也不要把 dev_* 当作 run_code 的程序内绑定。

若 visible 里没有 dev_* 但 hidden 里有：检查 policy deny / 显式 off，再用
tool_permission {"action":"on","names":["dev_*"],"scope":"session"} 恢复，下一轮模型请求生效。
若 hidden 里也没有：先查宿主是否加载了 dsh-super-injector、dev_plugin_status 是否正常
（注入器维护用），以及当前 profile/插件 reload 状态；这是注册或加载问题，不是清理策略，
不要靠反复等待或新建会话来碰运气。visible 里有但调用报错时，按实际错误排查工具实现，不要
把它归因于开关。无论开关如何，真正运行注入/重载/卸载前仍按工具说明核对目标与参数。
```

### 工具图同步

注入的系统提示词段也会写明：`dev_*` 经 `ctx.tools.register` 在工具层注册（不是自开关、
不是 PTC 程序内绑定），默认 `defaultAllow` / `cleanup.protect` 常驻，缺失时先看动态
`tool_permission action:"list"` 的 `visible` / `hidden`，再查宿主注册与 profile。

## 工具调用

```jsonc
// 只看状态：可见/隐藏、当前策略、本轮还剩什么
{ "action": "list" }

// 只对这一轮打开浏览器类工具（轮末自动关回去）
{ "action": "on", "names": ["dsh_browser_"] }

// 整会话打开一个分组
{ "action": "on", "group": "web", "scope": "session" }

// 这一轮临时禁掉危险工具（deny 优先于任何 allow）
{ "action": "off", "names": ["ops_bash"] }

// 每轮默认策略：允许 mcp_* 与 dsh_browser_*，禁掉 web_fetch
{ "action": "policy", "allow": ["mcp_", "dsh_browser_"], "deny": ["web_fetch"] }

// 全清：会话级 + 本轮 + policy 一次归零
{ "action": "reset" }
```

`names` 接受三种写法：精确工具名（`ops_grep`）、前缀（`dsh_browser_`、`agent_teams*`）、分组引用（`group:web`）。

`names`/`allow`/`deny` 也接受字符串形态（JSON 数组或逗号分隔）——绕过宿主参数校验的路径（回放、直调）传字符串时按此归一化，不会按字符拆分（`'shell'` → `s,h,e,l,l` 那种）。

### 预测式预热（`cleanup.warmup`，默认关闭）

开启后，模型还没开口要工具，插件就按三个信号把大概率会用的隐藏工具提前放进 allow：

| 信号 | 触发 | 预开什么 |
|---|---|---|
| a | query 命中 `intentMap` 关键词 | 前缀匹配的隐藏工具 |
| b | 调用历史里 A→B 共现（turn 差 ≤ 1） | B（当前未 visible） |
| c | turn ≤ 3 且工具池 ≥ 20 | 核心候选集中未 visible 的 |

预热工具有租期（默认 2 轮，复用 `cleanup.expiry.stableTurns` 口径）：到期未调用自动回收，调用过则刷新租约；回收挂在 pre-step 已有的重算点，不新造路径。预热失败 fail-open（只 warn、保持原 allow）。

开启 `cleanup.sourcePrior.enabled: true` 后，tools/change 接入的新工具若来源前缀（如 `mcp__rea__`）在跨会话先验文件里的调用率低于 0.05，直接判 dropped（`reason="source-prior"`），不进打分分母 —— 巨会话里「从没被真正用过的 MCP 来源」不再占着 schema 涨分母。先验文件缺失/损坏/超 30 天 → 整个特性 fail-open 回退打分口径。

## 动态注册表 `registerTool()`

工具名单不再在主程序里硬编码。插件通过导出的 `registerTool()` 自行注册工具，主程序无需改动即可识别并纳入开关/token/决策口径：

```js
import { registerTool } from 'dsh-tool-toggle'

// 注册一个新工具（带角色提示；可选携带工具定义）
registerTool({
  name: 'my_tool',
  definition: { /* 宿主工具定义 */ },
  trait: { core: true, autopick: true, autopickPriority: 10, roles: ['core'] },
})
```

- **顺序稳定**：注册表按注册顺序返回（`list()` / `names()`），保证 allow 签名稳定、不触发前缀失效。
- **明确报错**：重复注册或缺名抛 `ToolRegistryError`，由调用方捕获降级为 warn，不静默失败、不崩溃宿主。
- **兼容旧插件**：旧插件不调用 `registerTool()` 也能被识别和调用——`knownOf` 会把已知工具经 `ensureTool()` 惰性登记进注册表，统一走注册表查询。
- **角色**：`self`（插件自带开关工具，永远放行、绕过 deny）、`context`（压缩链路基础设施）、`core`（默认核心候选）、`autopick`（自动补候选）。上下文角色随 `config.contextTools` 动态收敛，`contextTools: []` 时退回普通口径。
## 验收：restrict 生效的判据

restrict 生效 ≠ visible 压到 2–3。判据（2026-12-10 真实会话实测定稿，替代旧的「visible=2–3」判据）：

- **继承工具被隐藏**：tool_permission list 的 hidden 里能看到 web_search/weather/dsh_browser_* 这类继承工具 —— 它们被 restrict 挡在请求 schema 外。
- **on/off 实时改变 visible**：对任一继承工具 on（本轮）→ visible +1、off → -1。这条比「全开 146 → 收窄后 3」更能证明 restrict 在工作：全开状态下 on 是空操作，只有 restrict 生效时 allow 集合才直接驱动可见性（实测 21 → 22）。
- **own-layer 工具与 SELF_TOOLS 豁免是预期行为**：restrict 的语义是「过滤这个 scope 继承的东西，不过滤它自己注册的东西」。会话形态里 own-layer 工具（如 19 个 ops_*）天然绕过 restrict，visible 地板 = own-layer 数 + 2（自工具），不是 2–3。想收窄 own-layer 工具得在注册层（ops 层）做，不是本插件的事 —— 别把 visible 比 2–3 大当成「没压干净」。
- **已知限制**：插件 ctx.logger 的 warn 输出不落盘（注入形态无持久 logger），pickBasicCore 挑不到时的 warn 原文不可查；验收以行为结果（allow 退回 SELF_TOOLS、继承工具被隐藏）为准，不以 warn 原文为准。

## 设计取舍：稳定的工具集 > 激进裁剪

**稳定的工具集同时省 schema token 和缓存；矛盾的根源不是「裁工具」，是「频繁改工具集」。**

本插件用 `restrict({ allow })` 动态增删工具定义，而工具 schema 是系统提示前缀的一部分 —— 每次 `allow` 变化都会重建 restrict、改写前缀、让上一轮缓存的 token 全部作废。所以：

- **不要**因为「某工具这轮没用到」就立刻装卸它。省下的几十到几百 schema token，抵不上一次前缀失效的损失。
- **要**让工具集尽早收敛并在回合内保持稳定：会话级一次开好（`scope:"session"`）、高频工具进 `cleanup.protect`、`turnScoped:false` 停用轮末回收。
- 极端的「全开不裁」同样不是最优 —— 那会回到 242k 前缀的老路。目标是**少变**，不是**不裁**。

判断某次改动值不值得：只在你确认「被卸掉的工具在可预见的若干轮内都不会再用」时才让它改变 allow 集合。

### 哪些工具不需要 `protect`

- **真正绕过 restrict 的 own-layer 工具**：前提是宿主把它们注册在 agent 自己的层、不在 `restrictableNames` 里；这类工具天然绕过 restrict，写 `protect` 冗余。**不能把 `ops_*` / `dev_*` 一概归入这类**：例如 dsh-super-injector 注入的 `dev_*` 在真实宿主的可 restrict 工具层里，会被默认放行后按分数清理——0.10.2 起它们靠默认 `defaultAllow` + `cleanup.protect` 常驻（见上文「开发工具默认常驻」），而不是靠「own-layer 自动豁免」。以 `tool_permission action:"list"` 的 `hidden` / `released` 与实际 restrictable 集合为准。
- **`tool_permission` / `tool_toggle`（SELF_TOOLS）**：永远放行，不需要 protect。
- **上下文管理工具（`contextTools`，默认 `compress` / `decompress` / `search_context` / `acp_status`）**：压缩链路基础设施，与自工具同级常驻放行，不需要 protect（详见下节）。
- 真正值得 pin 的是**会被 cleanup 打分装卸的高频继承工具**，如 `plugin_manager`、`edit`、`read`；`nebula` 自 0.10.3 起已默认 pin，无需手写。

### SELF_TOOLS 是逃生舱：不可被 `off`

`tool_permission` / `tool_toggle` 不会被任何路径从 allow 里删掉 —— 包括显式 `action:"off"`。这不是 bug，是设计：

- 关掉开关工具等于把模型锁在收窄后的集合里，**再也开不回来**。`compile()` 的三道关卡（core 自适应、restrictableNames 滤除、deny 循环）都对它们豁免。
- 所以要收窄它们**能操作的范围**，用 `policyDeny` 控制它们能开关哪些工具，而不是关掉工具本身。
- 如果你 `off` 了发现没关掉，这是预期行为。

### 上下文管理工具（`contextTools`）：常驻在场，v0.9.1 起

`compress` / `decompress` / `search_context` / `acp_status`（billion-context 的上下文管理工具）按普通工具参与 restrict 时，一旦会话里没被调用过就会被 cleanup 淘汰、被 restrict 挡在请求工具面之外 —— billion-context 代理判定 `surface=off`，压缩提醒 ARMED-SUPPRESSED、自动压缩链路失明。

v0.9.1 起它们与自工具同级：

- **恒进 allow**：不受 cleanup 淘汰、不进清理候选、不进死 schema 分母；
- **显式 deny 也绕不过**：`defaultDeny` 写它们的名字无效（与自工具同口径）；
- **工具图**里单独成段（「上下文管理工具（常驻在场，不归开关管）」），模型能看见它们不受开关管；
- **逃生门**：`contextTools: []` 整体退回旧行为（按普通工具参与 restrict/cleanup）。

一句话：开关工具管「可以开关的工具」，上下文管理工具是「永远在场的基础设施」。

## 配置

```yaml
coreTools: []                                   # 默认留空=自适应：先按内置候选(read/edit/todo_write/skill)取本安装形态交集；
                                                # 交集为空时按「基础工具优先」自动补（精确名 read/edit/pwsh/bash/todo_write/skill →
                                                # 前缀 ops_/dev_/agent_teams_/dsh_bus_/pipeline_/team_task_/file_/fs_），上限 4 个；
                                                # weather / acp_* / dsh_browser_* 永不入选；挑不到才退回两个自工具 + warn
defaultAllow: [dev_*, nebula]                  # 会话默认允许（模式）；默认放行已注册的 dev_* 开发工具与 nebula，[] 关闭
defaultDeny: []                                 # 会话默认禁止（模式），优先于 allow
contextTools: [compress, decompress, search_context, acp_status]  # 常驻放行的上下文管理工具（v0.9.1）；[] = 退回按普通工具管理
turnScoped: true                                # true = 临时开关轮末回收
groups: { web: [...], browser: [...], ... }     # 分组名 → 工具名列表
enabled: true
gate: { enabled: true, limit: 5, showInUi: true }  # 群消息门禁（可选）
diagnostics:                                    # 诊断埋点（阶段一，默认关闭）
  enabled: false                                # true 或 env DSH_TOOL_TOGGLE_DIAG=1
  path: diagnostics/tool-usage.jsonl            # 一行一次请求，相对进程 cwd
cleanup:                                        # 每轮强制清理（阶段二）
  enabled: true                                 # 关掉就退回「模型自主开关」
  lookbackTurns: 5                              # 打分的时间衰减窗口（轮）
  dropThreshold: 0.5                            # 低于该分即卸载（0~1）；默认 0.5 才收敛到 ≤5%
  protect: [dev_*, nebula]                     # 永不清理的工具/分组（等价 pin）；默认保护 dev_* 与 nebula（含先验/瞬态判死支路），[] 关闭
  protectCore: false                            # 默认 false：没在用的 core 也会被清
  coreGrace: 0.5                                # core 的宽松阈值乘子（0.5 = 只需一半分数就留）
  pendingExpiryTurns: 2                         # 未回调用在 chain 里的驻留期（轮）；0 = 永不回收
  expiry:                                      # 调用级令牌（结果未回 → 临时禁止 → 驻留窗口外回收）
    mode: call                                   # 只实现了 'call'；其余值回退 'call' 并 warn
    stableTurns: 2                               # 连续 K 轮在用保持稳定
    pendingRetentionTurns: 2                   # 驻留窗口外再宽限的轮数，超龄未回调用出队回收（默认 2）
```

#### 新增配置项（v0.5.24 起，默认全部关闭）

| 配置项 | 默认 | 作用 |
|---|---|---|
| `cleanup.warmup.enabled` | `false` | 预测式预热总开关 |
| `cleanup.warmup.maxWarmup` | `3` | 一轮最多预热几个工具（截断） |
| `cleanup.warmup.intentMap` | `{}` | query 关键词 → 工具名前缀映射，如 `{ "浏览器": ["dsh_browser_"] }` |
| `cleanup.warmup.useTransition` | `true` | 转移矩阵信号（A→B 共现，turn 差 ≤1） |
| `cleanup.warmup.stableTurns` | 复用 `expiry.stableTurns`（2） | 预热租期（轮），到期未调用自动回收 |
| `cleanup.adaptiveThreshold.enabled` | `false` | 自适应 dropThreshold 总开关 |
| `cleanup.adaptiveThreshold.shortSessionTurns` | `30` | turn < 该值算短会话 |
| `cleanup.adaptiveThreshold.giantToolPool` | `120` | 可见工具数 ≥ 该值算巨会话 |
| `cleanup.adaptiveThreshold.giantThreshold` | `0.3` | 巨会话阈值（短会话固定 0.5） |
| `cleanup.sourcePrior.enabled` | `false` | 来源级先验总开关（新接入 + 来源调用率 < 0.05 直接判死） |
| `cleanup.sourcePrior.path` | `~/.dsh/tool-toggle/priors.json` | 跨会话先验文件（离线预聚合，运行时只读） |
| `cleanup.sourcePrior.threshold` | `0.05` | 低于该来源调用率直接判 dropped（reason="source-prior"） |
| `cleanup.sourcePrior.maxAgeDays` | `30` | 先验文件 mtime 超龄视为过期、忽略（fail-open） |
| `diagnostics` JSONL `schemaCacheHit` 字段 | 自动 | 本次请求 allow 签名是否命中 schema token 缓存（汇总层消费） |
| `diagnostics` JSONL `cacheTrimReason` 字段 | 自动 | 本轮裁剪判定原因：`stable` / `insufficient-data` / `below-threshold`（区分「没触发」与「触发了但没省」） |
| `diagnostics` JSONL `interruptEventProbed` 字段 | 自动 | 中断探测位命中的事件名；`null` = 宿主不认任何候选名（诚实降级，区别于「没中断」） |
| `diagnostics` JSONL `decision.{kept,dropped}` 字段 | 自动 | 本轮清理归因（tool + reason），tool-report 汇总 reason 占比 |
| `diagnostics.dashboard.enabled` | `true` | 工具节省面板总开关（false → Host 路由不注册 404） |
| `diagnostics.dashboard.baselineTokens` | `11000` | 参考列，**不参与差值**（注释写明） |
| `diagnostics.dashboard.exportFormats` | `["md","json","html"]` | 导出格式白名单 |
| `diagnostics.dashboard.compareEnabled` | `false` | 跨会话对比开关 |
| `cleanup.warmup.intentMapPath` | 未设 | 意图词表外部文件（~/ 展开；改词表不用重编译） |
| `cleanup.adaptiveThreshold.secondOrder.enabled` | `false` | 二阶校准总开关（滞回防振荡，默认关闭） |
| `cleanup.adaptiveThreshold.secondOrder.relaxBelow` | `0.05` | 转移频次低于此值时阈值放宽 |
| `cleanup.adaptiveThreshold.secondOrder.tightenAbove` | `0.2` | 转移频次高于此值时阈值收紧 |
| `cleanup.adaptiveThreshold.secondOrder.relaxedThreshold` | `0.6` | 放宽态阈值 |
| `cleanup.adaptiveThreshold.secondOrder.tightenedThreshold` | `0.25` | 收紧态阈值 |
| `cleanup.sourcePrior.priorPath` | 等价 path | priors.json 路径（任务书配置名） |
| `cleanup.cacheAware.enabled` | `false` | 缓存命中率分叉总开关（命中率过低允许更激进裁剪） |
| `cleanup.cacheAware.minHitRate` | `0.5` | 命中率（allow 签名相邻不变占比）低于该值切激进模式 |
| `cleanup.cacheAware.windowTurns` | `10` | 命中率统计窗口（条签名） |
| `cleanup.cacheAware.aggressiveThreshold` | `0.35` | 激进模式的 dropThreshold（比默认 0.5 更狠） |
| `cleanup.transientSource.enabled` | `false` | 瞬态来源在线校验总开关（来源批整体消失达阈值判瞬态） |
| `cleanup.transientSource.threshold` | `2` | 来源工具整体消失累计轮数达该值判瞬态（reason="transient-source"） |
| `cleanup.ownLayer.enabled` | `true` | own-layer 用量上报（只读汇总，零行为影响） |
| `cleanup.ownLayer.prefixes` | `ops_,dev_,agent_teams_,dsh_bus_,pipeline_,team_task_,file_,fs_` | own-layer 前缀表（与面板同源口径） |

token 估算口径（v0.6.0 起）：CJK 1.5 token/字 + 其余 0.25 token/字 —— 纯英文与旧 chars/4 完全一致，中文-heavy schema 不再系统性低估。`npm run tools:report` 输出含「清理决定归因（reason 占比）」与「前缀失效比」参考列。

### 会话中途接入的工具（`tools/change` 同步）

`restrict({ allow })` 是**施加时刻的快照**。若某个工具集在会话中途才注册进来
（典型：MCP 连上后一次接入几十个工具），它不在旧 `allow` 里就会被永久滤掉——
面板看得见、模型永远拿不到。插件监听宿主的 `tools/change`（零参数事件，
`dsh-tools/lib/index.js:411`）并做两件事：

1. **合并**：同一同步批里的事件只排一次微任务冲刷，冲刷对每个活跃会话重算一次 `allow`
   （N 个会话 = N 次 `view()`，与事件数无关）；
2. **去重**：`allow.join('\u0000')` 签名没变就不重建 `restrict()`，
   所以 43 个工具批量接入的长尾是 N 次 `view()` + 1 次重建，而不是 43N 次。

冲刷期间到达的事件不丢弃（含 `restrict()` 自身引发的、幂等的那一次）：记 `pendingDirty`
并在本轮冲刷后补跑一次，自激那轮 `allow` 不变、不会成环。
契约用例见 `tests/known-sync.test.mjs`（H1–H7）。

> 指标口径：插件自身的 `tool_permission`/`tool_toggle`（`SELF_TOOLS`）与上下文管理工具（`contextTools`，v0.9.1）永远放行，
> 但**不进清理候选、也不进死 schema 的分母**——模型不调用它们是设计使然，
> 算进去只会把 5% 阈值往坏处推、并掩盖真实死重。

### 诊断埋点（`diagnostics`）

关闭时**零额外开销**：不注册 `agent/pre-step` 监听、不深拷贝 schema、不碰文件系统。

打开后每个 step 写一行 JSONL，字段：

| 字段 | 含义 |
| --- | --- |
| `sessionId` / `turn` / `step` | 会话、轮次（用户消息计数）、本轮第几步 |
| `queryLen` / `queryHash` | 本轮用户输入的长度与 sha256 前 16 位（**不存原文**） |
| `enabledTools[]` | 本步进入请求的定义：`name` + `estimatedDefinitionTokens`（按 token 降序） |
| `toolDefinitionTokens` | 定义 token 总计（与 11k 基线同口径） |
| `calledThisTurn[]` | 本轮已被模型调用的工具名 |
| `callCountTotal` / `callCounts` | 本会话累计调用次数 / 每工具累计次数 |
| `estimator` | 估算器标识（全仓只有 `src/tokenize.ts` 的 `estimateTokens()`，`chars/4@1`） |

口径（经真实会话探针校正，2026-12-08）：

- `enabledTools` 取宿主 `tools.schemas(agent)` —— 即 `dsh-tools` 的
  `schemas(scope, toolSet) → definitions().map(projectToolSchema)` 投影出的**模型可见定义**，
  与真实请求同源，不是插件自己猜的集合。
- **调用记录读 `agent.session.derived`，不读 `payload.messages`**：实测宿主在 `agent/pre-step`
  投递的 `messages` 与 `await next()` 返回的 `decision.messages` 恒为空数组
  （186 工具的真实会话连跑 35 步全为 0，见 diagnostics/pre-step-payload.jsonl）；
  完整转录挂在 `agent.session.derived`，形如 `{ role, content: [{ type: 'tool-call', id, name, arguments }] }`。
- `turn` 优先取宿主 `payload.turn`（与阶段二清理同一轮次基准），缺失时退回用户消息计数。
- 估算口径 `chars/4`：中文约 1–1.5 token/字，**绝对值偏低**；占比类指标不受影响。

汇总：

```bash
npm run tools:fixture                                  # 造 20 工具 / 5 轮 / 12 个死 schema 的 fixture
node scripts/tool-report.mjs --path diagnostics/fixture-tool-usage.jsonl
```

输出把**死 schema 占比与 5% 阈值并排**（硬指标），工具定义 token 只作参考列；
`--strict` 时超阈值退出码为 1，`--json` 出机器可读结果。

### 工具节省面板（diagnostics.dashboard，默认开启）

访问路径（Host 路由，prefix `/tool-toggle`）：

- `/tool-toggle/dashboard?sessionId=<id>` —— 独立 HTML 面板（内联 CSS/JS，无外部依赖）
- `/tool-toggle/data?sessionId=<id>` —— JSON（summary / rounds / tools / decisions）
- `/tool-toggle/export?sessionId=<id>&format=md|json|html` —— attachment 导出（md 摘要+逐轮+明细；json 与 /data 同构；html 静态快照数据内联；PNG 不实现——浏览器打印为 PDF）
- `/tool-toggle/compare?sessionA=<id>&sessionB=<id>` —— 跨会话对比（compareEnabled:true 时）

右侧栏「工具节省」tab → iframe 指向 dashboard（只读诊断数据，不写、不触发任何工具开关；路由 404 或数据 empty → 降级文案）。

#### decision.reason 枚举（与任务书命名映射）

cleanup.ts 实际枚举：`core` · `core-grace` · `pinned` · `explicit` · `inflight` · `chain` · `relevant`（= 任务书 "score"：词面+衰减双高分保住）· `stale`（判卸）· `source-prior`（来源先验判死）。self-tool / own-layer 不进 cleanup reason（它们是 dashboard 的 costClass口径，记录「为什么永远在」由面板成本类别承担）——审计面由 costClass 四类 + decision 联合覆盖。

#### 口径（防误读，写进导出脚注）

- costClass 四类：`attributable`（继承工具，restrict/cleanup 隐藏后省下的算收益）/ `own-layer`（ops_*/dev_* 等绕过 restrict，固定成本）/ `self-tool`（tool_permission/tool_toggle + 上下文管理工具，固定成本）/ `core-floor`（自适应核心集，固定成本）
- **savedAttributableTokens** = attributable 且 status 非 visible 的工具 token 之和 —— 仅此计入收益
- **fixedCostTokens** = ownLayer + selfTools + coreFloor，不参与节省计算
- **baselineTokens** 仅参考列，不用于任何差值 —— 基线本身含 fixed cost，直接相减会把固定成本误算成节省
- 与既有验收口径一致：visible 地板 = own-layer 数 + 2（固定成本地板）

#### 面板截图

（占位：面板 = 摘要卡片【可见/全量 · 本轮定义 token（基线仅参考）· 可归因节省 · 固定成本】+ 逐轮折线【实线定义 token / 虚线可归因节省 / 浅色带固定成本地板】+ 工具明细表【按成本类别筛选】+ 决策归因）

### 真实会话基线（`npm run tools:baseline`）

诊断埋点只在开启的会话里留 JSONL；真实会话没开也不要紧 —— 宿主落盘的 `request/header`
事件里存着**当时真正发给模型的完整工具定义数组**，可以直接重建基线，不用重跑会话：

```bash
npm run tools:baseline -- --session <会话目录|jsonl|jsonl.zstd> [--out diagnostics/real-session-baseline.jsonl] [--stdout]
npm run tools:baseline                                  # 不传 --session 时取最近一个落盘会话
```

`--session` 三种落盘形态都认：`.jsonl`（裸）、`.jsonl.zstd.jsonl`（旧宿主）、`.jsonl.zstd`（当前宿主，
每批事件一帧 zstd，按 magic 切帧逐帧解压）。

每行与 `diagnostics/tool-usage.jsonl` 同构，另有四列口径说明：

| 列 | 含义 |
| --- | --- |
| `toolDefinitionTokens` | `header.tools` **全量** chars/4 —— 模型当时真实支付的定义 token（参考基线） |
| `deadSchemaDenominator` | 剔除 `SELF_TOOLS` 与 `contextTools`（常驻基础设施）后的 chars/4 —— **死 schema 占比只用这个分母**，与 `diagnostics` 同口径 |
| `selfToolsExcluded` | 实际命中的常驻基础设施工具数（自工具 + 上下文管理工具）；`0` 表示该会话里插件未启用（两列相同不是漏算） |
| `turnSource` | `turn/start` / `header-fallback` / `renumbered` —— 每行 `turn` 的来源，可审计 |

`turn` 编号规则：`turn/start` 与 `tool/call` 自带同一套编号，`request/header` 没有 turn，
按 `seq` 归到前一条 `turn/start`；fork 会话的 turn 从父会话值起（例如 37），
**照原样使用、不重编号**，报告头打 `fork-detected firstTurn=…` 留痕，否则窗口运算会错位。
header 早于首个 `turn/start` 时取首轮编号并打 `header-before-first-turn: seq=…`，不静默取 0。

`callsSample`（前 3 行给全量，供 `expiry` 单测直接复用）里 `resultSeq` 记**首次**结果到达的
`seq`，`rewriteSeq` 记同一 `callId` 被上下文折叠重写后的 `seq`；尾部汇总给三行配对健康度：
`resultDuplicates`（折叠重写对数）、`orphanResults`（result 的 call 不在本会话，fork 跨会话）、
`callsWithoutResult`（发出未回）。消费方是清理的驻留期判定：`callsSample.turn` 与 `agent/pre-step`
的 `payload.turn` 是同一套编号（R7 断言），单测能直接拿它构造「发出轮 / 下一轮 / 过期轮」，不需要换算。
本机 51 轮会话实测：13 条 header、`118,474` token、
死 schema `17/32 = 54.27%`、`resultDuplicates=6 orphanResults=0 callsWithoutResult=0`。

## 每轮强制清理（`cleanup`）

不让模型自己决定关（MemTool 的结论：自主关闭 0–60%，强制判断 90–94%）。每轮用户输入进来、
工具定义组装之前，插件固定跑一次清理判断，**不问模型**：

| 步骤 | 做什么 |
| --- | --- |
| 输入 | 当前可见工具（name + 描述）、`agent.session.log` 里的调用记录、本轮 query |
| 打分 | `0.5 × 描述/名字与 query 的词面重合 + 0.5 × 时间衰减`；query 出现完整工具名直接记 1 分 |
| 衰减 | `recency = 1 − age / (lookbackTurns + 1)`，`age` = 距上次调用的轮数 |
| 卸载 | 分数 < `dropThreshold` 且不在任何保护名单 → 移出请求 |

保护规则（优先级从高到低，全部有单测）：

1. `coreTools`（`protectCore: true` 时）
2. `pinned`：`cleanup.protect` 配置 + 会话里 `{action:"on", scope:"session"}` 打开的工具
3. `explicit`：本轮 query 里点名要用的工具
4. `inflight`：已发出 `tool/call`、结果还没回来的工具
5. `chain`：上一轮调用过的工具（`turn - callTurn <= 1`）—— 清理跑在本轮第一个 step，本轮的调用还没发生，「同一轮内不拆断」物理上做不到

`inflight` 有驻留期（`pendingExpiryTurns`，默认 2 轮）：`tool/call` 有、`tool/result` 永远没有时
（回合被中断、agent 被 kill、落盘截断），旧实现里那条记录再也清不掉 —— 这个工具被 `inflight`
**永久** pin 住，此后每轮都卸不掉，而且指标上看不出来（它每轮都算「在用」，死 schema 占比反而变小）。
驻留期 = 发出轮 + 下一轮仍按在飞处理，超过就退出保护、交回打分判定（`usage` 的时间衰减照旧兜底），
并打一条 `dsh-tool-toggle: inflight expired turn=… count=… names=…` 让这次撤销可见。
`pendingExpiryTurns: 0` 回到旧行为（永不回收）。调用级令牌的回收宽限是另一个键 `expiry.pendingRetentionTurns`（默认 2），与 inflight 驻留分开。
真实会话上这条的触发次数是 0（`calls without result: 0`），所以它在真实数据里只能证明「不误伤」，
证明不了「有收益」；它防的是中断/截断这类真会话里没出现的情况，行为由 `tests/history.test.mjs` 的合成事件覆盖。

### 调用级临时令牌（`cleanup.expiry`，阶段四）

`expiry.mode: 'call'`（默认）把「正在被用」交给 **callId 生命周期**而不是轮次打分：`tool/call`
入队（callId → 工具名与轮次）、`tool/result` 出队；下一轮请求组装前 `evaluateExpiry()` 从队列**重算**
deny 集合 —— 结果回了就不在队列里自然不再禁止，结果迟迟不回且超出 `stableTurns` 窗口才临时禁止。
折叠重写（同一 callId 的第二份 result）记 `rewriteSeq`、不重置 `resultSeq`，重写不是新结果，
不能延长驻留。孤儿 result（fork 跨会话）忽略不抛。

与 `forceDenied` 分开持有、分开触发：`forceDenied` 轮级（`runCleanup` 每轮算一次），
`expiryDenied` 请求级（`evaluateExpiry` 每次请求组装前算一次），`compile()` 的 deny 取并集 ——
清理与过期不合并成一个函数。「连续 K 轮在用保持稳定」：`usage.lastUsedTurn` 落在最近
`stableTurns` 轮内的工具不因一次未回结果被临时禁止。轮次不可知（turn/callTurn 缺失）时
不判，宁可漏禁止也不误禁止。失败 fail-open：warn 一条，集合原样保留。

面板与诊断：`tool_permission list` 把两类卸载**分开报** —— `released`（本轮清理强制卸载）与
`expiring`（本轮 expiry 临时禁止）。两者都在 `output.schema.properties` 里显式声明为
`array of string`（不进 `required`，因为 `gate` 这类条件字段不该被牵连），
`tests/cleanup.test.mjs` 的 S1 用**真跑出来的返回值抽键**与 schema 双向对照，并覆盖
`gate.showInUi` 的两种配置 —— 「返回值加了字段、schema 忘了加」会直接红，不必等真宿主的
输出校验报错（`released` 就曾这样裸奔：返回值有、schema 没有，假宿主不校验，全绿）。

轮次解析只有一处（`resolveTurn`）：`payload.turn` 给了就用，没给才用 `state.turns + 1`，
清理与 expiry 共用它。两处各写一遍时，改一处忘另一处就会出现「清理按 turn 6 算、expiry 按
turn 5 算」这类只差一轮的错位 —— 两边都不报错，只是判定年龄差 1。

游标起点：`logCursor` 与 `expiryCursor` 初值都是 `-1`（v0.4.1 起），判定是 `seq > cursor`。
宿主 `seq` 从 1 起，所以 `-1` 与 `0` 在真机上等价；但若宿主某天改成从 0 起，`0` 初值会静默
丢掉第一条 `tool/call`（既不进 `usage`、也不进 expiry 队列），`-1` 则不会。
`tests/history.test.mjs` 的 T10 与 `tests/cleanup.test.mjs` 的 X1 分别钉住这两条通路 ——
它们是两个独立的初值，改一处忘另一处就只剩半条通路。

`'turn'` / `'ttl'` 是**配置位**：配了会 warn「未实现」并回退 `'call'`，不静默改变行为。

`chain` 在默认参数下与分数判定**冗余**，这是算出来的，不是缺陷：`recency = 1 − age / (lookbackTurns + 1)`、
`score = 0.5 × recency`，默认 `lookbackTurns: 5` 时链窗口内 age 0/1 的分数是 0.5 / 0.4167，
本来就高于阈值（非 core 0.3、core 0.15），而 `chain` 只覆盖 age 0/1 —— 于是 `chainTurns: 0` 与默认 1
放行同一批工具，区别只在判定路径（`reason` 从 `chain` 变成分数或 `core-grace`）。这条等价性有断言钉着
（`tests/history.test.mjs` 的 T9/T9b/T9c）。
`chain` 真正起作用的区间是阈值抬高或窗口缩短：非 core 工具在 `dropThreshold > 0.4167` 时（age 1 的分数掉到线下），
或 `lookbackTurns < 2` 时（分母 2，age 1 的分数只剩 0.25）——比如 `lookbackTurns: 1` 配默认阈值就属于这一档，
上一轮调用过的工具靠 `chain` 兜住，否则会被误杀。按这两个条件调参时才需要关心 `chain`。

纯函数、确定性：`src/cleanup.ts` 的 `planCleanup()` 不读 wall clock、不用随机数，同样输入必然同样输出。
清理失败 **fail-open**：`ctx.logger.warn('dsh-tool-toggle: cleanup failed, keeping tool set unchanged: …')`，
集合原样保留，回合照常结束。被卸掉的工具会出现在 `{action:"list"}` 的 `released[]` 里，
面板据此同步显示为关闭，不会「面板开着、实际没注入」——会话级 `on` 会同时写 `pinned`，下一轮不会被清理打回。

### 默认配置已经达标，不需要额外调参

v0.3 把两个默认值一起改掉，硬指标直接在默认配置下成立：

| 配置 | fixture 死 schema | 真实会话（186 工具） | 说明 |
| --- | --- | --- | --- |
| **v0.3 默认**：`coreTools` 4 个 + `protectCore:false` + `coreGrace:0.5` | **0.00%**（0/357 token） | **0.00%**（1,497 token，省 96.00%） | 没在用的 core 也清；用过的 core 靠 `coreGrace` 稳留 |
| 旧默认：`coreTools` 12 个 + `protectCore:true` | 39.87%（358/898） | 59.96%（3,739 token） | core 全常开，短会话里 6–8 个从没被调用 = 结构性死重 |

> **口径说明（防误读）**：表中第二列「真实会话」是 **fixture 复跑**口径（`npm run tools:fixture` 造的样本会话），不是某次活会话的账单实测。活会话能否省下这笔，取决于 `restrict` 是否成功施加：若 `coreTools` 含本安装形态不存在的工具名，`restrict()` 会抛 `names unknown global tools` 并被 `applyTo` 吞掉——插件装着但零效果（实测根因：本形态 restrictableNames 里 `read`/`edit`/`todo_write`/`skill` 一个都没有）。当前版本起 `coreTools` 默认留空，内置候选按 `restrictableNames` 自适应过滤，未知名按「本安装形态不存在」处理而不是让整个 restrict 失败。
交集为空时**不会**退回「全开」或「塞一个能用的工具」，而是按「基础工具优先」顺序（精确名 `read/edit/pwsh/bash/todo_write/skill` →
前缀 `ops_/dev_/agent_teams_/dsh_bus_/pipeline_/team_task_/file_/fs_`）从 `restrictableNames` 里挑最多 4 个，且 `weather`、`acp_*`、
`dsh_browser_*` 这类非通用工作工具永不入选——避免「核心集自适应」却把 `weather` 塞进来的意外存活。若连基础工具都挑不到，
allow 只留两个自工具并打 warn：逃生舱仍在，但新会话默认不该是零工具。

`coreGrace` 的作用：core 的判定阈值是 `dropThreshold × coreGrace`（默认 0.25），所以 core 只需很弱的信号就留——
本轮 query 里出现相关词、或 `lookbackTurns` 内调用过一次，就不会被摘。真正一次没用过的才清。
想要「核心工具永远在请求里」的老行为，把 `protectCore` 设回 `true` 并自行加长 `coreTools` 即可，代价见上表第二行。

**`coreTools` 不等于「永不卸载」**：`coreTools` 只是「默认就放行的候选」+ `coreGrace` 宽松阈值。
一个 core 工具如果连续超过 `lookbackTurns` 轮没被调用、且本轮 query 也没有任何词面命中，
它会被清理掉（这是死 schema ≤5% 的前提：短会话里用不到的基础工具不该每轮付 schema）。
**要让某个工具永不卸载，用 `cleanup.protect`（走 `pinned` 规则，优先级高于分数、不受 `coreGrace` 影响）**：

```yaml
cleanup:
  protect: [read]        # 无条件保留，直到 reset
```

运行期也可以用 `tool_permission` 的 `action:"on", scope:"session"`：会话级开启会自动进 `pinned`。

## 预测预热开启后矩阵门槛不变（回归断言）

`cleanup.warmup.enabled: true` 开启后，`tests/predict.test.mjs` 的 R1 用例在同一份 fixture 上
重跑死 schema 占比断言：≤5% 且非 core 死 schema 归零 —— 与预热关闭时同档。三个信号在
默认配置下都不新增死工具（intentMap 默认为空、转移信号只预热调用过的工具、阶段信号只预热
核心候选），所以门槛不回退。这条断言随 `npm test` 一起跑。

v0.6.0 全部新能力（预热 / schema 缓存 / 自适应阈值 / 来源先验 / inflight 对齐 / 决策归因 / 分脚本估算）默认关闭或零配置，`npm run verify` 全绿即总验收：matrix-threshold 短 ≤5% / 巨 ≤20% 不回退，cleanup / diagnostics / expiry 存量用例零改动全过。

v0.7.2 优化批（33/35/38/39/43/48）回归断言（新增 5 个测试文件，随 `npm test` 跑）：`cache-aware`——同输入同输出、命中率数据不足 fail-open 走稳定阈值，默认关闭时门槛不回退；`transient-source`——同来源同轮去重、跨轮累计、达阈值全 drop、无来源前缀不受影响；`interrupt`——返回清掉条目数、空队列 0、纯函数不改入参（实际清空由调用方执行，探测位缺失时降级为 no-op）；`compaction-reconcile`——无变化/compaction 桶/plugin 桶/unattributed 四桶归因确定性；`doc-check`——正例（README 与代码常量一致）exit 0、反例（README 缺配置默认值）exit 1 指出漂移。own-layer 用量与失效归因只在 tool-report 汇总层输出，零行为影响。

v0.8.1 观测补强（零行为变化）：`resolveTrimMode` 返回 `reason`（stable / insufficient-data / below-threshold），写进 JSONL `cacheTrimReason`——面板能区分「开关关闭/命中率高所以没触发」与「数据不足 fail-open」；中断探测位命中的事件名写进 JSONL `interruptEventProbed`，宿主不认任何候选名时记 warn——「猜错了」可见，区别于「没中断」。

v0.7.1 优化批（13-17/19/21/23-25/28/30-32）：tools/change 撤下即 deny、list 报剩余驻留期（inflight/expiryRetentionLeft 分开命名）、turn 跳变 warn、两套 pending 键启动校验、restrict 抛错根因可见化、转移矩阵在线学习（0.9 衰减）、intentMap 外部文件、二阶自适应滞回、前缀失效指标进 cleanup-projection、priors.mjs 离线聚合、verify:thresholds 快速通道、graphVersion、JSONL schemaVersion、prepublish.mjs 发布前三检。

面板口径与 visible 地板一致（= own-layer 数 + 2）：tests/dashboard.test.mjs V5 断言 savedAttributableTokens（3 个 attributable hidden 之和）与 fixedCostTokens（own-layer + self-tool + core-floor）不相交，core-floor 计入固定成本 —— 固定成本地板不被误算成节省。
## 真实会话 2×2（`npm run tools:matrix`）

`scripts/cleanup-matrix.mjs` 按 header 顺序重放 `planCleanup`，把 `dropThreshold × chainTurns`
的四格数字摊开。`cleanup-projection.mjs` 做不了这件事：它的口径是「调用过就算用过」，
按轮衰减没参与判定，`chainTurns` 在它上面必然同数。

```bash
npm run tools:matrix -- --session <会话.zstd 或 .jsonl> [--session <第二个>] \
  [--drop-threshold 0.3,0.5] [--chain-turns 0,1] [--lookback 5] [--json]
```

| 会话 | 设置 | token/请求 | 非 core 死 schema（末轮） | 非 core 死 schema（逐轮平均） | 卸载过的工具数 |
| --- | --- | ---: | ---: | ---: | ---: |
| 短（11 header / 163 工具） | 不清理 | 31,493 | 93.13% | 93.08% | 0 |
| 短 | 0.3 / chain 0 | 4,440 | 66.67% | 54.66% | 156 |
| 短 | 0.3 / chain 1 | 4,729 | 66.67% | 48.63% | 152 |
| 短 | 0.5 / chain 0 | 1,865 | 0.00% | 12.12% | 162 |
| 短 | 0.5 / chain 1 | 2,308 | 0.00% | 2.60% | 159 |
| 巨（85 header / 61 工具） | 不清理 | 29,303 | 58.62% | 65.97% | 0 |
| 巨 | 0.3 / chain 0 | 6,910 | 0.00% | 28.90% | 441 |
| 巨 | 0.3 / chain 1 | 7,183 | 0.00% | 27.70% | 438 |
| 巨 | 0.5 / chain 0 | 4,307 | 0.00% | 20.71% | 441 |
| 巨 | 0.5 / chain 1 | 4,950 | 0.00% | 19.80% | 440 |

口径（三条都必须记住，否则数字会被误读）：

1. **分母是「非 core」**。测量当时的默认 `coreTools`（`read/edit/todo_write/skill`）**不会**被放开（当前版本 `coreTools` 默认已留空改自适应，此处是 v0.3 测量口径）：
   插件的 `compile()` 把 core 当底色，清理只决定**额外**开哪些。所以「整段会话没调用过的
   core」在真实的 `allow` 里根本不在 —— 那部分是本插件本来就要付的固定成本，算进「清理
   没清干净」是错的归因。`dead(全量)` 也一并输出，供与阶段一口径对照。
2. **token 是 chars/4 估算**，绝对值偏低，比例不受影响。
3. **短会话在旧默认 `dropThreshold: 0.3` 下到不了 ≤5%**（v0.5.6 起默认已改 0.5）：兜底保住的是 `todo_write`（core，
   `core-grace` 0.5×0.3=0.15 阈值下用过的永不掉）+ 5 个 `relevant` 命中的工具，剩下
   9 个非 core 死 schema（`agent_teams_reassign_task`、`dsh_browser_back`、
   `dsh_browser_reference_list`、`dsh_browser_request_takeover`、`dsh_bus_send`、
   `list_agents`、`subagent_fork`、`tool_permission`）在整段会话里从没被调用 ——
   它们的词面与 query 有重叠，0.3 阈值下判为 relevant。**这不是清理失灵，是「词面相关」
   这条规则在阈值低时的固有代价**；把默认阈值提到 0.5 就能到 0%。
5. **chain 半径在巨会话上的边际收益已实测（2026-12-09，`--chain-auto-turns` 测量）**：巨会话逐轮均非 core 死 schema 的**地板 ≈19%**——`0.5` 阈值下 chain 0/1/2/3 分别 20.71% / 19.80% / 19.42% / 19.08%，半径从 1 扩到 3 只多压 0.72pp；`--chain-auto-turns 30`（前 30 轮不启用 chain，模拟「turns ≥ 30 才自动开」）比全程 chain 还略差（chain=2：19.74% vs 19.42%）。结论：**巨会话的地板由「本轮新接入、还没被调用」的工具决定，chain 半径不是瓶颈，chain 自动推荐的收益上限 ~1pp**——T3 的 20% 门槛维持，但余量按推荐 N=3 的 19.08% 只有 0.92pp，判读时注意。
4. **巨型会话 85 个 header 里有 1 个 236k token 的 MCP 尖峰**（`mcp__rea__*` 一次性接入
   207 个工具、下一轮又全部撤掉），那是宿主侧 connect/disconnect，不是本插件能消掉的，
   所以看「逐轮平均」而不是「峰值」。

**验收门槛（CI 守护，`tests/matrix-threshold.test.mjs`）**：两个数字并排写，谁都不是谁的替代——

- **短会话（分母 = 已开启且全程可判定的工具）逐轮均非 core 死 schema ≤ 5%**：任务书硬指标。
- **巨会话（分母含「本轮新接入、尚未可判定」的工具，见口径 4）逐轮均 ≤ 20%**：已发布值 19.80% + 余量的回归门槛，**不是硬指标**——巨会话的 5% 在这个分母口径下结构性不可达。

完整会话由 `DSH_MATRIX_SHORT_SESSION` / `DSH_MATRIX_GIANT_SESSION` 指定；找不到时退回仓库自带最小样本（`tests/fixtures/matrix-*-sample.jsonl`，各前 3 条 header），样本模式只断言「清理有效（严格低于基线）」——≤5% 是全量会话属性，3-header 样本撑不起这个数。样本也不在才 SKIP。

关键结论：**默认 `dropThreshold: 0.5`（v0.5.6 起）在「工具池大且调用稀疏」的会话上收敛到 0%**；
旧默认 `0.3` 实测到不了 ≤5%（短会话 66.67%），那是 v0.5.6 之前的口径；巨型会话两种阈值末轮都到 0%，
逐轮平均 20–29% 主要来自「本轮新接入、还没被调用」的工具。`chainTurns` 的作用随阈值升高而缩小：
0.3 时它把平均死比从 54.66% 压到 48.63%（多保 1 轮），0.5 时 12.12% → 2.60%。

## 兼容

`tool_toggle` 仍然可用，是 `tool_permission` 的别名（同一实现）。旧调用 `{action:"on", group:"web"}` 现在默认按**本轮**生效；要维持旧的常驻行为，显式传 `scope:"session"`。

## 构建

```bash
DSH_CHECKOUT=<checkout> bash scripts/build.sh   # tsc 编译 src → lib
node tests/gate.test.mjs                        # 44 项断言（开关/门禁）
node tests/cleanup.test.mjs                     # 48 项断言（清理纯函数 + 保护规则 + fail-open + fixture 硬指标 + schema 形状 + expiry 接线 + 轮次同源）
node tests/history.test.mjs                     # 30 项断言（未回调用驻留期：到达/重写/过期/幂等/接线 + chain 等效性）
node tests/expiry.test.mjs                       # 14 项断言（调用级临时令牌：同轮不启停/K 轮稳定/callId 生命周期/孤儿忽略）
node tests/cleanup-matrix.test.mjs                # 7 项断言（2×2 矩阵脚本：确定性 / chain 子集 / 部分 header / 多帧 zstd）
node tests/matrix-threshold.test.mjs           # 4 项断言（2×2 硬指标门槛：短会话逐轮均 ≤5% / 巨会话 ≤20% / 两份都严格低于基线；样本不存在则 SKIP）
node scripts/cleanup-projection.mjs             # 真实会话复跑对比（读阶段一的 JSONL）
npm run check                                   # tsc --noEmit（无 checkout 时自动找 npx 缓存里的 tsc）
npm run verify                                  # check + test
```

`scripts/build.sh` 在找不到 `$CHECKOUT/node_modules/.bin/tsc` 时会自动退到
`scripts/tsc.mjs`（依次尝试 `DSH_CHECKOUT` / 本地 `node_modules` / `~/.dsh/npm-cache/_npx` / PATH），
所以只有运行时 asar 的机器也能编译。Windows 上没有可用 bash（例如 WSL 未装发行版）时用
`npm run build:node`（等价 `node scripts/tsc.mjs -p tsconfig.json`），不经过 bash。

### 发布（本机专用坑：gh-proxy 镜像 push）

git remote 是 `gh-proxy.com` 镜像，凭证 helper 没配（`credential.https://gh-proxy.com.provider=generic`
但无 helper），直接 `git push` 卡在 `could not read Username`。解法：`GIT_ASKPASS` 指向一个调
`gh auth token` 的 `.cmd`，push 时带 `GIT_TERMINAL_PROMPT=0` 并清掉空的 credential helper：

```bat
GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=D:\dsh-plugins\_gh-askpass.cmd git -c credential.helper= push origin main vX.Y.Z
```

**发布前检查（三条并列，缺一不发）**：

1. **先 fetch 确认远端**：`git fetch origin && git log --oneline HEAD..origin/main` —— 有输出说明远端被并行推进过（本仓库 v0.5.10 / v0.5.11 两次撞号都因此发生），先 rebase 再定版本号，绝不本地直接定号推。
2. **gh-proxy push**：按上面 bat 块带 `GIT_ASKPASS` / `GIT_TERMINAL_PROMPT=0` / 清 credential helper。
3. **tag 必须建 Release**：推 tag 与 `gh release create` 绑一步，发完 `gh release list` 回读。

**推 tag 和建 Release 必须绑成一步**：`git push origin vX.Y.Z` 之后必须
`gh release create vX.Y.Z` —— 只有 tag 没有 Release 时，市场和安装入口拿到的
还是旧版本，等于没发（本仓库 `v0.1.1`、`v0.5.3` 都踩过：tag 推了、Release 漏建，
事后才发现）。发完用 `gh release list` 回读确认每个 tag 都有 Release。

`src/types/cordis.d.ts` 提供了 `@deepseek-ai/cordis`
的 ambient 声明，让 `check` 在缺少 cordis 类型包时仍能给出真实结论。
