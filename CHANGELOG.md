## 0.10.4

- 修复市场详情页「包含的组件」为空：`cordis.patch.yml` 此前留空 `[]`，市场页 rows 取自 bundle patch 的 insert，详情页因此显示「这个插件不包含任何组件」，看着像没装好。
- 改法：补 insert row（id: dsh-tool-toggle）。desktop profile 走注入器（registry）动态装配、不走 patch insert，无双实例风险。
- 验证：`npm test` 全绿（exit 0）。

## 0.10.3

- 星云记忆工具 `nebula`（dsh-memory 注册）加入默认常驻：新增 `DEFAULT_PERSISTENT_TOOL_PATTERNS = ['nebula']`，`defaultAllow` 与 `cleanup.protect` 的默认值都包含它。
- 病灶：PTC 会话里 `nebula` 属于「会被 cleanup 打分装卸的高频继承工具」，新会话尚未调用时按死 schema 被卸掉，模型反复找工具（tool-hunting 循环）。
- 改法：`defaultAllow` 让已注册的 `nebula` 在初始请求即进入 allow；`cleanup.protect`（pinned）让它不被普通打分、`source-prior`、`transient-source` 判死。仍可显式 `off` / `defaultDeny`，或把两键设为 `[]` 回到旧行为。
- README 增补「星云记忆工具默认常驻」小节。

## 0.10.2

- 新增 `DEFAULT_DEV_TOOL_PATTERNS = ['dev_*']`，`defaultAllow` 与 `cleanup.protect` 默认都包含它：开发工具不再因为「新会话还没调用过」被闲置清理卸掉。
- 工具图提示词同步：默认常驻、仍可显式管理、先查实际注册与 `tool_permission action:"list"`；区分普通宿主层工具与 PTC 程序内绑定工具。
- 新增 `dev-tools-default` 回归（默认 schema、初始放行、闲置清理仍清普通工具、后注册工具、显式 deny/off/reset、两键 `[]` 回退、source-prior 保护）。

## 0.10.1

- 修复空 `coreTools` 时 `pickCore` 核心集塌缩：宿主实际提供 `read`/`edit`/`skill`/`todo_write` 但插件内注册表尚未登记分布元数据时，会在 `pickCore` 里把 restrictable 中存在的默认核心工具补登记 core/autopick 角色后再走选择链；不再只剩 SELF_TOOLS，也不再误报“没有可自动放行的基础工具”。
- 新增 `known-sync` H8 回归：空 coreTools 下四个基础工具自动进入核心 allow 且无相关告警。
- 打包 `files` 加入 `tool-catalog`/`tool-registry`（lib 与 src），修复 0.10.0 打包漏掉运行时依赖文件的问题。

## 0.10.0

- 工具名单改为运行时注册表：主程序不再硬编码任何工具名列表，新增工具通过 `registerTool()` 注册即可被识别，无需改主程序。
- 兼容层 `ensureTool()`：旧插件不调用 `registerTool()` 也能被惰性登记、统一识别与调用。
- `pickCore`/`compile`/`runCleanup`/`recordStep`/`tool_permission` 全部走注册表查询，顺序稳定、allow 签名稳定。
- 目录模块 `tool-catalog.ts` 单点定义 SELF/context/核心候选/分组/前缀；`constants.ts` 改为再导出。
- 新增 `tests/tool-registry.test.mjs` 13 项回归：动态注册/注销、顺序稳定、旧工具兼容、shell 权限/参数拼装/执行器绑定。

## 0.7.1

- **机制缝隙修补**：tools/change 撤下工具立即从 allow 删除（不等 cleanup）；list 报 inflightRetentionLeft / expiryRetentionLeft（两个 pending 键分开命名）；turn 跳变（fork/重放）warn 可见化；两套 pending 键都显式设置且不等时启动 warn；restrict 抛错 warn 带 allow 全名单（根因可 grep）。
- **预测升级**：转移矩阵在线学习（会话内 A→B 共现，0.9 衰减，确定性）；intentMap 外部文件（intentMapPath，改词表不用重编译）；二阶自适应阈值（连续 N 轮观测死 schema 占比 → 放宽/收紧，滞回防振荡）。
- **观测补盲**：cleanup-projection 输出前缀失效比（allow 签名变化次数 / 记录数）；scripts/priors.mjs 跨会话来源先验离线聚合（任务 10 数据前提）。
- **工程卫生**：npm run verify:thresholds（matrix+predict 门槛快速通道）；工具图段附 graphVersion；JSONL 每行 schemaVersion；scripts/prepublish.mjs 发布前三检（远端可达 / gh-proxy / tag 绑 Release）。
- **测试**：tests/refine.test.mjs 20/20（13-17/19/21/23-25/30-31 契约）。

## 0.7.0

- **工具节省面板（diagnostics.dashboard，默认开启）**：Host 路由 /tool-toggle/{dashboard,data,export,compare} + 右侧栏「工具节省」tab（iframe 只读）。面板把 token 节省按可归因口径拆两栏：savedAttributableTokens（attributable 且非 visible）计入收益，fixedCostTokens（own-layer + self-tool + core-floor）固定成本不参与差值；baselineTokens 仅参考列。导出 md/json/html 携带口径脚注，跨会话对比（compareEnabled）。
- **口径**：costClass 四类（attributable/own-layer/self-tool/core-floor），每个工具必落入其一，未分类 fallback own-layer + warn；visible 地板 = own-layer 数 + 2 与既有验收一致。
- **测试**：tests/dashboard.test.mjs 40/40（V1 空态/V2 形状双向对照/V3 关闭 404/V5 数值断言/V6 分类完整/V7 基线不参与差值/X1-X5 导出与 query 原文禁令）。

## 0.6.0

- **预测式预热（cleanup.warmup，默认关闭）**：predictWarmup() 纯函数三信号（query 意图关键词 → 前缀映射 / A→B 转移共现 turn 差 ≤1 / 会话前期大池子预开核心候选），预热工具带租期（复用 expiry.stableTurns 口径），到期未调用自动回收，挂在 pre-step 已有重算点；compile 里与 pinned/explicit 同级参与 allow，forceDenied 豁免；失败 fail-open。
- **schema token 增量缓存（默认开启）**：compile() 对 allow 签名做 LRU 64 缓存，命中跳过逐工具估算；schemaHash（投影 + 排序键 + sha256）变化才重算。诊断 JSONL 增字段 schemaCacheHit。
- **自适应 dropThreshold（cleanup.adaptiveThreshold，默认关闭）**：resolveThreshold() 纯函数，短会话（turn < 30 且工具数 < 120）用 0.5、巨会话用 giantThreshold（默认 0.3）；关闭时恒返回配置值。
- **前缀失效指标**：tool-report 汇总层新增 prefixInvalidations / 记录数（allow 签名变化次数），JSON 与文本输出都有，不改 JSONL 行结构。
- **来源级先验（cleanup.sourcePrior，默认关闭）**：新接入工具若来源前缀调用率 < 0.05（跨会话 priors.json，运行时只读、缺失/超龄 fail-open）直接判 dropped（reason="source-prior"），不进打分分母 —— 巨会话死 schema 的结构性来源被点名处理。
- **cleanup/expiry 在用口径对齐**：cleanup 的 inflight 保护 = history.pending ∪ expiry 队列 active callId 工具，callId 生命周期表达的「结果未回」不再漏保护。
- **决策归因字段**：diagnostics 每行 decision.{kept,dropped}[].{tool,reason}，reason 枚举复用六级保护规则 + score + source-prior；tool-report 汇总输出各 reason 占比。
- **CJK/ASCII 分脚本估算**：estimateTokens 改按脚本分类（CJK 1.5/字 + ASCII 0.25/字），纯英文与旧 chars/4 完全一致，中文-heavy schema 不再系统性低估。
- **测试**：新增 predict（30）/ adaptive-threshold（15）/ schema-cache（19）三套契约用例；npm test 全绿，matrix 门槛（短 ≤5% / 巨 ≤20%）不回退；顺带修复 fixture-diagnostics 的 0.3.0 mock 迁移遗漏。

## 0.5.23

- **工具图注入修复**：section 调用从裸字符串改为具名对象（name + text），与宿主 API（dsh-genui / dsh-tencent-docs 同款）一致——v0.5.22 传裸字符串被宿主静默跳过，工具图段从未渲染；模型不知道工具可开关的根因即此。
## [0.5.14] - 2026-12-10

### 修复：tool_permission 的 names/allow/deny 字符串入参按字符拆分

- **病灶**：绕过宿主 `defineTool` 参数校验的路径（回放、直调、旧载荷、某些 transport 把数组序列化成字符串）传字符串 `names` 时，`targets.push(...args.names)` 按字符展开（`["shell"]` → s,h,e,l,l），精确名永远匹配不上，表现为「申请了工具但工具集不变」。宿主严格校验下字符串本会被拒（INVALID_ARGS），但插件不能假设所有调用都过校验。
- **改法**：新增 `normalizeStringList()`——字符串先试 `JSON.parse`（最常见序列化形态），失败按逗号切；names/allow/deny 三处统一走它。数组入参行为不变。
- **测试**：`tests/gate.test.mjs` 新增 6zs 块——JSON 字符串、逗号分隔字符串、policy 字符串 allow/deny 三形态，断言不出现单字符条目。

## [0.5.13] - 2026-12-10

### 文档：README 发布节补「发布前检查三条」——fetch 撞号检查入发布流程

- **病灶**：v0.5.12 发布时本地定号 0.5.10 才发现远端已被并行推进（v0.5.10 build:client 修复、v0.5.11 工具图），撞号后靠 rebase + 跳号 0.5.12 补救 —— 补救对，但流程缺「发布前 fetch」这一检查项。
- **改法**：README 发布节新增「发布前检查（三条并列，缺一不发）」：① fetch 确认远端（有输出先 rebase 再定号）；② gh-proxy push 口径；③ tag 必须建 Release 并回读。与 gh-proxy push 坑、tag-Release 绑定并列成发布流程三条检查项。

## [0.5.12] - 2026-12-10

### 文档：验收判据从「visible=2–3」改为「restrict 生效」（真实会话实测定稿）

- **病灶**：v0.5.4 起把「restrict 生效」的验收判据写成「visible 压到 2–3」，但本安装形态里 read/edit/todo_write/skill 不在 restrictableNames、ops_* 是 own-layer（绕过 restrict），自适应挑不到核心工具是**正确行为** —— 用 visible 绝对值当判据会把修好的会话误判成没修好。
- **定稿判据（README「验收：restrict 生效的判据」节）**：① 继承工具（hidden 里的 web_search/weather/dsh_browser_*）被隐藏；② tool_permission on 一个继承工具后 visible +1、off 后 -1（全开时 on 是空操作，21→22 的 +1 才是 restrict 在工作的决定性证据）；③ own-layer 工具（ops_*）和 SELF_TOOLS 豁免 restrict 是预期行为，visible 地板 = own-layer 数 + 2；④ logger warn 不落盘是已知限制，验收以行为结果为准。
- 同步记一笔：ops_* own-layer 工具的 token 想省得在 ops 层收窄，不是本插件能控的。
>>>>>>> 65bb314 (docs: 验收判据从「visible=2–3」改为「restrict 生效」——真实会话实测定稿（README 新增验收节 + CHANGELOG 0.5.10）)
<<<<<<< HEAD
## [0.5.11] - 2026-12-10

### 工具图（load-time 系统提示词段）：模型一加载就看到工具世界

新增 `src/graph.ts` + `graph` 配置 + 系统提示词段注入（`inject` 增加 `systemPrompt`）：
- 有哪些工具（分组全清单）、依赖（`graph.dependencies` 显式声明，缺省按分组口径）、怎么申请（`tool_permission on/policy`）、
  什么情况下会被关闭（cleanup 规则原样：lookback/阈值/coreGrace/protect/expiry）、查看现状入口（`action:"list"` 的五个字段）；
- 人用的常驻插件（提示词增强 `@lidaxi/prompt-enhance`、提问引导 `dsh-help-me-to-ask`）在图中标注「常驻开启、不归工具开关管」——
  两者只注册 webServer/UI、不注册模型工具，清理与开关天然碰不到它们；
- 新增 `tests/graph.test.mjs` 17 项验收（全部通过）；`tool_permission action:"list"` 输出加一行指向工具图段的提示。
=======

## [0.5.9] - 2026-12-10

### 修复复核发现的 build 脚本 Windows 失败 + README 重复键 + 补 turns 回归测试

- **build:client 在 Windows + tsdown 已装时失败（复核实测）**：`spawnSync` 直接执行 `.cmd` 抛 EINVAL（`status=null error=EINVAL`），错误被静默吞成 exit 1——完整依赖的机器上默认 `npm run build` 是坏的。修法：`scripts/build-client.mjs` Windows 分支加 `shell: true`，错误显式打印。实测 tsdown 装/未装两种状态 build 均 exit 0。
- **README 配置示例两个同级 `expiry:` 键**：v0.5.6 加 `pendingRetentionTurns` 时插了一个 `expiry:` 块，原 `mode/stableTurns` 的 `expiry:` 块还在——YAML 重复键，后者覆盖，新键从示例配置里消失（照抄文档配 0/5 无效）。修法：合并成单块。
- **turns 双计补回归测试**：`tests/gate.test.mjs` 块 9——turn-stopping 后 5s 内的 idle 兜底不得让 `turn.number` +2（此前零覆盖，正是 v0.5.6 假修逃过 verify 的原因）。
- 已知限制（如实记录）：idle 去重是 5s 窗口（`Date.now() - lastTurnEndAt < 5000`）——turn-stopping 到 idle 间隔超过 5s（慢会话/挂起）仍会 +2；窗口内修好，不是无条件修好。

## [0.5.8] - 2026-12-10

### 修复：运行期打开「工具表里还没有的工具」会让 restrict 整体失效（其他会话申请工具失败的根因）

- 病灶：`compile()` 只把 **core** 名字对 `restrictableNames` 滤一遍；`tool_permission on` 写进 `extra/turnExtra` 的名字（如注入器 watchdog 清场后的 `dev_inject_plugin`）直接进 allow。宿主 `restrict()` 见到未知 global 名抛 `names unknown global tools`，`applyTo` 吞掉后 `state.applied` 永不落盘——**整个 allow 集合失效，连已知的 core/自工具一起看不到**，下一轮每次 applyTo 都重抛。用户「打开一个还没注册的工具」反而把会话打回全开/零收窄状态，表现为「申请了工具但永远不生效」。
- 改法：`compile()` 末尾对**全部** allow 条目按 `restrictableNames` 过滤，未知名 drop + warn（fail-open：宁可少放一个，也不让 restrict 整体抛错）。core 过滤保留（更早的路径）。
- 测试：`tests/gate.test.mjs` 新增块 8——宿主 restrict 对未知名抛错（真实 dsh-tools 行为），断言打开 `dev_inject_plugin` 后 restrict 仍被调用、allow 只含已知名、已知 core 不受影响。48/48。
- 触发场景：注入器 watchdog `purge-stale-tools` 清掉 dev_* 工具后、工具重注册前的窗口期里开工具——现在 fail-open 而不是整体失效。

## [0.5.7] - 2026-12-09

### 修复 v0.5.6 的三处假修/遗漏（复核发现）+ build 降级

- **P1⑦ turns 双计（v0.5.6 纸面修复）**：`lastTurnEndAt` 只有声明/读取/清除，从未被赋值——idle 的 5s 去重是死代码，turns 照旧一轮 +2。修法：`agent/turn-stopping` 处理器在 `endTurnScope` **之前**打标记（`stateOf(agent.id).lastTurnEndAt = Date.now()`），idle 兜底据此跳过；pre-step/created 重置标记。lib 编译产物已含赋值（`lib/index.js:397`）。
- **P0③ README（v0.5.6 声称同步实际没做）**：`git diff` 无 README。修法：配置表 `dropThreshold: 0.3 → 0.5`、`coreGrace` 乘积 `0.15 → 0.25`、口径 3/关键结论两段改写为「v0.5.6 起默认 0.5 收敛，旧默认 0.3 是历史口径」。
- **retention 语义反转（v0.5.6 新引入）**：`index.ts` 把 `pendingExpiryTurns` 直接喂给 `pendingRetentionTurns`，README 里该键 `0 = 永不回收`（inflight 口径）→ 用户按文档设 0 得到最快回收。修法：独立键 `cleanup.expiry.pendingRetentionTurns`（默认 2，schema + PluginConfig 接口都已加），不复用 `pendingExpiryTurns`；README 同步说明两个键分开。
- **build 链回归（v0.5.6 引入）**：默认 `build` 改成 `build:node && build:client`，tsdown 缺失时直接失败。修法：`build:client` 改走 `scripts/build-client.mjs`——tsdown 未安装时 warn 并跳过（exit 0），host bundle 不受影响；`@types/node` 补进 devDependencies（此前靠 checkout junction，npm install 清空 node_modules 后 check 会挂）。
- 验证：`npm run verify` 全绿（197 PASS / 0 FAIL，九套件）；`npm run build` 在 tsdown 已装/未装两种状态下均成功；`lib/index.js` 回读确认标记赋值存在。
- 备注（复核第⑤条）：裸 clone 先 `npm install`（npm 7+ 自动装 peerDependencies），check/test 即可跑；此前「卡 dsh-pipeline-bot」已修，「卡 peerDep」是缺 install 步骤，不是代码问题。

## [0.5.6] - 2026-12-09

### 修复：外部核查发现的 P0/P1——expiry 永久锁死、轮次双计、core 传参错位、默认阈值口径失真

- 病灶（P0①②）：`expiry.pending` 只有 `tool/result` 到达才出队，没有按轮次的过期回收——结果永不返回（用户中断/agent 被 kill/落盘截断）会让 pending 记录永生，工具进 `expiryDenied` 后永久锁死（`usage.lastUsedTurn` 永不更新，deny 条件永真）；且 `action:"on"`/`"reset"` 只清 `forceDenied`，不碰 `expiryDenied`，模型连自救的开关都看不见。
- 改法：`evaluateExpiry` 新增 `pendingRetentionTurns`（默认 2，与 `cleanup.pendingExpiryTurns` 同口径）——驻留窗口（`stableTurns`）外再超龄的未回调用直接出队记 `done`，工具恢复可用；`action:"on"` 从 `forceDenied` **和** `expiryDenied` 里摘除；`action:"reset"` 一并清 `expiryDenied` + 丢弃未回队列。
- 病灶（P1⑦）：`agent/turn-stopping` 与 `agent/status idle` 对同一轮各调一次 `endTurnScope`，`state.turns += 1` 在空判断之前，正常一轮 +2，`resolveTurn` 的 fallback 与 `lastCleanupTurn` 去重全建在错位的计数上。改法：idle 兜底加 5s 去重（turn-stopping 已收口则不再计数）；新轮的任何 `agent/pre-step` 与 `agent/created` 重置标记，快速连转不再吞轮。
- 病灶（P1⑨）：`runCleanup` 传 `core: config.coreTools`（默认 `[]`），真正放行的是 `compile` 里 `pickBasicCore` 自适应挑的核心集——planCleanup 眼里默认没有 core，`protectCore`/`coreGrace` 整套机制空转。改法：抽 `pickCore(agentId)`，`compile` 与 `runCleanup` 共用同一份。
- 病灶（P1⑧）：`history.ts` 与 `index.ts` 取 callId 顺序相反（`data.callId` 优先 vs `message.toolCallId` 优先），同一 result 可能一边判已回、一边判在飞。统一为 `message.toolCallId → message.source.callId → data.callId`。
- 病灶（P0③）：默认 `dropThreshold: 0.3` 达不到 README 宣称的硬指标（README 自认要 0.5 才收敛），门槛测试却用非默认 `0.5` 给默认值背书。改法：默认改 `0.5`，补 `.min(0).max(1)` 范围校验，README 口径同步。
- 其他：gate 配置防御性解析（缺 `.default()` 时宿主省略整段会炸）+ 投递重试上限 5 次（防坏消息 250ms 无限重试刷屏）；删死代码 `ALWAYS_VISIBLE`/`MATCH_PREFIX`；`tests/gate.test.mjs` 去掉跨仓库 import（裸 clone 跑不了测试），deliver 契约本地等价实现；补 `build:client`（tsdown）脚本与 devDep，client 面板不再是无构建的死代码。
- 验证：`npm run verify` 全绿（check 干净 + 全部测试套件通过，新增 E5c 驻留期外回收断言）；`tests/expiry.test.mjs` 的 E2/E5 断言按有界 deny 窗口（`stableTurns ≤ age < stableTurns+retention`）改写，E5c 覆盖回收路径。

## [0.5.5] - 2026-12-09

### 安全：脱敏 fixture 里从真实会话带进来的微信 AppID/AppSecret（GitHub secret scanning 告警）

- 病灶：`tests/fixtures/matrix-giant-sample.jsonl` 在 v0.5.2（commit `ee23b81b`）加入时，从真实会话日志截取样本，未脱敏就带进了微信 AppID `wx…`（7 处）与 AppSecret（5 处）——出现在 `agent/inbox/spliced` / `user/message` / `assistant/message` / `tool/call` 的事件文本里。GitHub secret scanning 在 `matrix-giant-sample.jsonl#L15` 命中并告警。这些凭据与插件测试无关（测试只重放 `request/header.tools`），但任何有仓库读权限的人可见。
- 改法：把 fixture 里的 AppID 与 AppSecret 逐一替换为 `wxREDACTED…` / `REDACTED_APPSECRET…` 占位串；只改事件文本字段，JSONL 结构、`request/header.tools`、seq/turn 一律不动，测试口径零影响。
- 验证：全文搜索两个凭据串均 0 命中；JSONL 全行可解析（TOTAL_BAD=0）；`npm run verify` 40/40 全绿。
- 提醒：凭据已在 git 历史里存在（ee23b81b 起），仅改当前文件不能从历史中抹除。建议到微信公众平台重置 AppSecret；历史清洗需 `git filter-repo` 强推（破坏性，另行决定）。

## [0.5.4] - 2026-12-09

### 修复：默认 coreTools 在本安装形态下全错 → restrict 抛错被吞 → 插件装着但零效果；交集为空时补齐基础工具，避免新会话零工具

- 病灶：旧默认 `coreTools: [read, edit, todo_write, skill]` 在本机 `restrictableNames`（146 个，全是 `acp_*/agent_teams_*/dsh_browser_*/dev_*` 系）里一个都不存在。`tools.restrict({ allow })` 遇到未知 global 名直接抛 `names unknown global tools`，被 `applyTo` 的 catch 吞掉 → 没有任何工具被收窄，visible 停在 146 全开。debug 首行证明 restrict 本身工作正常（另一会话曾 `applied allow=[tool_permission,tool_toggle]`），「外层 allow 覆盖」假设排除。
- 改法：`coreTools` 默认改 `[]`；`compile()` 三段式——① 显式配置优先，完全尊重；② 留空时先按 `CORE_CANDIDATES` 与 `restrictableNames` 取交集；③ 交集为空时按「基础工具优先」从 restrictableNames 自动补最多 4 个：精确名 `read/edit/pwsh/bash/todo_write/skill` 优先，其次前缀 `ops_/dev_/agent_teams_/dsh_bus_/pipeline_/team_task_/file_/fs_`；`weather`、`acp_*`、`dsh_browser_*` 永不入选（修「核心集自适应却把 weather 塞进来」的意外存活）；挑不到才退回 `SELF_TOOLS` + warn。core 名字仍逐个对 restrictableNames 过滤，未知名只 drop、不让整个 restrict 失败。`src/index.ts` 与 `lib/index.js` 同步改（旧流程只改了 lib，重建会丢）。
- 验证：本机真实 146 工具名实测 交集=[]、auto-pick=`[dev_build_plugin, dev_clear_routes, dev_fix_patch, dev_heal_links]`、hasWeather/hasAcp/hasBrowser 全 false；有 pwsh 的形态优先 `read/edit/pwsh`；纯噪声形态返回空数组。新会话 visible 从「只剩 2 个自工具」变为含真实工作工具。自检 40/40（7+4+10+19），`tsc --noEmit` 干净，`node --check lib/index.js` 通过。
- 对 issue #1 的影响：其「巨会话地板 ≈19%」是 fixture 复跑值，建立在 restrict 曾未生效的活会话假设上；活会话重新测量后地板可能不同，已补进 issue #1 适用范围说明。

## [0.5.3] - 2026-12-09

### 测量：巨会话 chain 半径地板（`--chain-auto-turns`）+ 口径结论

- 病灶：②（chain 按会话尺寸自动推荐）开工前需要「chain 半径在巨会话上的地板」这个数，但脚本只能全程同参数重放，量不出「前 30 轮不启用、之后启用」的运行时形状。
- 改法：`runCell` 增 `chainAutoTurns`（`--chain-auto-turns N`：前 N 轮 chain=0，之后才按 `chainTurns` 保护，模拟 `state.turns ≥ N` 触发）；chain 子集断言在只跑单条 chain 时跳过配对而不是崩。
- 实测（巨会话 85 header，`0.5` 阈值）：chain 0/1/2/3 逐轮均 = 20.71% / 19.80% / 19.42% / 19.08%——半径 1→3 只多压 0.72pp；`--chain-auto-turns 30` 比全程 chain 略差（chain=2：19.74% vs 19.42%）。`0.3` 阈值同形态（28.90% → 27.43%，auto30 28.24%）。
- **结论（已写进 README 口径 5）**：巨会话地板 ≈19%，由「本轮新接入、还没被调用」的工具决定，chain 半径不是瓶颈——chain 自动推荐收益上限 ~1pp，是否实现由这个数决定，不靠想象。
- **②（chain 按会话尺寸自动推荐）不实现**：chain 半径收益上限 ~1pp、`--chain-auto-turns 30` 触发形状实测净负（0.5/chain=2：19.74% vs 全程 19.42%）、地板由会话结构决定——为 1pp 加 config 键 + turns 分支是复杂度换负收益。结论见 README 口径 5，测量工具留在仓库供换样本复用。
- **T3 门槛维持 20%**：实测地板 19.08%，余量 0.92pp；收紧到 19.5% 余量只剩 0.42pp，换巨会话样本会误红——门槛防回归，不贴地板卡。
- 测试：全量 182 条（8 套件），`npm run check` 干净。
- 注：`10b320f`（tag v0.5.3 快照）里本节条目曾排在标题上方，节序排版已在 `ff6bba0` 修正，tag 快照保留原样——纯排版，不影响安装与运行时，不为它多切版本。


## [0.5.2] - 2026-12-09
### 补证：门槛的存放处与可回归性（`tests/fixtures/` 样本 + README 验收口径）

- 病灶一：巨会话门槛 20% 的理由只写在测试注释和 CHANGELOG 里，README 的「验收口径」没有——下一份交接读到「死 schema ≤5%」和「巨会话门槛 20%」会以为是两个指标。
- 病灶二：SKIP 在 CI 里等于门槛不存在——env 没配 `DSH_MATRIX_*` 时 T1/T3 永远 SKIP。
- 病灶三：T1 红灯证据只在会话里跑过，没进版本历史；测试计数 178 → 182 也没写差量归因。
- 改法：README 验收口径补两行并排（短会话 ≤5% 是任务书硬指标；巨会话 ≤20% 是「已发布值 + 余量」的回归门槛，分母含本轮新接入工具，5% 结构性不可达）；`tests/fixtures/matrix-{short,giant}-sample.jsonl`（各前 3 条 header）让样本模式在无外部日志时断言「清理有效（严格低于基线）」——≤5% 是全量会话属性，3-header 样本实测 9.52%，样本不背这个数；v0.5.1 条目补上 T1 红灯原文与 178 → 182 归因；README 发布节记 gh-proxy push 的 `GIT_ASKPASS` 解法。
- 测试：全量 182 条（8 套件，本机完整模式 4 条；无外部日志时样本模式 3 条），`npm run check` 干净。

## [0.5.1] - 2026-12-09

# Changelog

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.5.0] - 2026-12-08

### 新增：真实会话 2×2 矩阵（`scripts/cleanup-matrix.mjs`）

- 病灶：`scripts/cleanup-projection.mjs` 的口径是「`callCountTotal > 0` 就算用过」，按轮衰减根本没参与判定 —— 所以它在同一份输入上，`chainTurns 0/1` 必然同数，「2×2」是假的。
- 改法：新脚本按 header 顺序**重放** `planCleanup`（`--drop-threshold` / `--chain-turns` / `--lookback`），输出每格 `token/请求`、非 core 死 schema（末轮 / 逐轮平均）、卸载工具数、保护原因分布；并自带两条断言：**同输入同输出**（两轮重放逐字节相同）、**chain 只增加保护**（`dropped(chain=1) ⊆ dropped(chain=0)`，反过来就报错而不是默默出一张表）。多帧 `.zstd` 逐帧解码（Node 的 `zstdDecompressSync` 只吃第一帧）；`request/header` 里**没有 `tools` 键**的部分 header 不计入样本并单列计数。
- 测试：`tests/cleanup-matrix.test.mjs` 7 条（跳过部分 header / turn 归属 / 确定性 / chain 子集 / baseline 死比 / 清理后严格低于 baseline / 多帧解码）。全量 182 条（8 套件）。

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

1. **分母是「非 core」**。默认 `coreTools`（`read/edit/todo_write/skill`）**不会**被放开：
   插件的 `compile()` 把 core 当底色，清理只决定**额外**开哪些。所以「整段会话没调用过的
   core」在真实的 `allow` 里根本不在 —— 那部分是本插件本来就要付的固定成本，算进「清理
   没清干净」是错的归因。`dead(全量)` 也一并输出，供与阶段一口径对照。
2. **token 是 chars/4 估算**，绝对值偏低，比例不受影响。
3. **短会话的 `dropThreshold: 0.3` 那两行到不了 ≤5%**：兜底保住的是 `todo_write`（core，
   `core-grace` 0.5×0.3=0.15 阈值下用过的永不掉）+ 5 个 `relevant` 命中的工具，剩下
   9 个非 core 死 schema（`agent_teams_reassign_task`、`dsh_browser_back`、
   `dsh_browser_reference_list`、`dsh_browser_request_takeover`、`dsh_bus_send`、
   `list_agents`、`subagent_fork`、`tool_permission`）在整段会话里从没被调用 ——
   它们的词面与 query 有重叠，0.3 阈值下判为 relevant。**这不是清理失灵，是「词面相关」
   这条规则在阈值低时的固有代价**；把默认阈值提到 0.5 就能到 0%。
4. **巨型会话 85 个 header 里有 1 个 236k token 的 MCP 尖峰**（`mcp__rea__*` 一次性接入
   207 个工具、下一轮又全部撤掉），那是宿主侧 connect/disconnect，不是本插件能消掉的，
   所以看「逐轮平均」而不是「峰值」。


### 新增：2×2 硬指标门槛（`tests/matrix-threshold.test.mjs`）

- 病灶：八列数字只写进了 CHANGELOG 和 Release notes，没有任何断言守护——以后有人改 `dropThreshold` / `chainTurns` / `planCleanup`，死 schema 逐轮均会漂而 `npm test` 仍然全绿，「硬指标 ≤5%」名存实亡。
- 改法：新测试用两份真实会话（短 `session-b96620b1`、巨 `session-38b959e6`，路径可用 `DSH_MATRIX_SHORT_SESSION` / `DSH_MATRIX_GIANT_SESSION` 覆盖，找不到则 SKIP，与 R6 同款策略）跑 `runCell(0.5 / chain 1)`，断言：短会话逐轮均非 core 死 schema ≤ 5%（实测 2.60%）、巨会话 ≤ 20%（实测 19.80%——巨会话 5% 是结构性不可达：分母里含「本轮新接入、还没被调用」的工具，见 README 口径 4）、两份都严格低于不清理基线（93.08% / 65.97%）。
- 验证门槛真的咬人（证据随版本走，不留在会话里）：临时把短会话门槛压到 2% → T1 红在 `mean=2.60% > 2%`，恢复 5% → 4/4 绿。
- 测试计数 178 → 182：新增 4 条为 `tests/matrix-threshold.test.mjs` 的 T1–T4；`npm run check` 干净。
- 样本兜底：完整会话由 `DSH_MATRIX_SHORT_SESSION` / `DSH_MATRIX_GIANT_SESSION` 指定；找不到退回 `tests/fixtures/matrix-*-sample.jsonl`（各前 3 条 header），样本模式只断言「清理有效」——≤5% 是全量会话属性，3-header 样本撑不起这个数（实测样本逐轮均 9.52%）。


### 修复：游标初值 `0` → `-1`，`seq=0` 事件不再被静默跳过

- 病灶：`logCursor` 与 `expiryCursor` 初值都是 `0`，判定是 `seq > cursor`（history）与 `seq <= cursor` 跳过（expiry）。宿主 `seq` 从 1 起，所以生产上等价于「还没消费过」；但这是一个**依赖宿主编号起点**的隐式约定 —— 若宿主某天改成从 0 起，第一条 `tool/call` 既不进 `usage`（清理看不到它被调用过）、也不进 expiry 队列（超窗后不会被临时禁止），且指标上完全看不出来。
- 改法：两个初值都改成 `-1`（语义是「已消费到的最大 seq」，起点 -1 才与 `seq > cursor` 自洽）；`seq <= cursor` 跳过判定、变短检测 `logCursor > 0` 都不动。
- 测试：`tests/history.test.mjs` T10a–d（seq=0 计入 usage、有结果不进 pending、游标推进到 1、重扫不重复计数）、`tests/cleanup.test.mjs` X1（装配级：seq=0 的未回 call 在 turn 3 进入 `expiring`）。26 → 30、47 → 48 项，全量 185 条。

### 变更：`list` 报 `expiring`、`released` 补进 schema、轮次解析收敛到 `resolveTurn`

- 病灶一：`released` 一直在 `list` 返回值里（面板与 B5 都在读），却从未写进 `output.schema.properties`，而顶层是 `additionalProperties: false` —— 测试里的假 host 不跑宿主的输出校验，于是「声明与实现漂移」全绿通过，只有真宿主（或校验器收紧时）才炸，与 `gate.current` 的 `type: ['string','null']` 是同一个失败模式：测试绿、上线报。
- 病灶二：`evaluateExpiry` 算出的 `expiryDenied` 对外完全不可见（`list` 只报 `forceDenied`），线上无法区分「清理卸的」与「结果未回临时禁的」。
- 病灶三：`runCleanup` 与 expiry 各写一遍 `hostTurn > 0 ? hostTurn : state.turns + 1`，改一处忘另一处就会出现「清理按 turn 6、expiry 按 turn 5」这类只差一轮的错位，两边都不报错，只是判定年龄差 1。
- 改法：抽出 `resolveTurn(state, payload)` 两个消费者共用；`list` 增 `expiring: [...state.expiryDenied].sort()`；`output.schema.properties` 显式声明 `released` / `expiring`（`array of string`，不进 `required`；`additionalProperties: true` 只留给 `gate` 里可为 `null` 的 `current`/`currentText`）。
- 测试：`tests/cleanup.test.mjs` 新增 S1-a…d（schema 形状 + 双向覆盖，两个 host 分别跑 `showInUi:false`/`true`）、W1a…d / W2（expiry 接线：入队 → 超窗禁止 → `list.expiring` 可见 → 结果回来解禁）、C2（宿主缺 `turn` 时清理与 expiry 同源）。37 → 47 项。
- 证据（先红后绿，实测复现）：删掉 `output.schema.properties` 里 `released`/`expiring` 两行声明后 rebuild，S1-b/S1-d 红在 `missing=released,expiring`（45/47），恢复声明后 47/47 —— 这条断言真的抓得住「返回值加了、schema 没加」。全量 `npm test` 180 条全绿。

### 新增：`cleanup.expiry` 调用级临时令牌（`mode: 'call'` 最小可用）

- 病灶：`expiry.mode: 'call'` 的调用级临时令牌在代码里不存在 —— `pendingExpiryTurns` 只是给 `inflight` 保护加驻留期，`chain` 收窄也只是补丁；「call 入队 → result 出队 → 下一轮请求组装前从 deny 移除」这条请求级通路没有实现。
- 改法：新增 `src/expiry.ts`（纯函数）：`expiryEnqueue`（call 入队，同一 callId 重复入队 no-op，同轮连续调用同一工具不重复启停）、`expiryDequeue`（result 出队，首次记 `resultSeq`、折叠重写记 `rewriteSeq` 且不重置 resultSeq、孤儿 result 忽略）、`evaluateExpiry`（请求组装前从 pending 队列**重算** deny 集合：驻留窗口内不判、最近 `stableTurns` 轮仍在用保持稳定、轮次不可知不判）。状态 `expiryDenied` 与轮级 `forceDenied` **分开持有、分开触发**（`runCleanup` 轮级 vs `evaluateExpiry` 请求级），`compile()` 的 deny 取并集，清理与过期不合并成一个函数。`'turn'`/`'ttl'` 是配置位：配了 warn「未实现」并回退 `'call'`。
- 测试：`tests/expiry.test.mjs` 14 项（E1 同轮不启停 / E2 K 轮稳定 / E3 resultSeq 首次 rewriteSeq 二次 / E4 轮次不可知 / E5 全集重算不累积）。
- 真实会话三列数字（`npm run tools:baseline`，estimator chars/4@1）：

| 会话 | default / `'call'` 死 schema 占比 | token 合计 | 配对健康度 | `'turn'` |
| --- | --- | --- | --- | --- |
| 短（13 请求 / 692 调用） | 17/32 = 54.27% | 118,474 | dup=6 orphan=0 **callsWithoutResult=0** | n/a（未实现，留配置位） |
| 长（25 请求 / 546 调用） | 50/66 = 73.50% | 265,092 | dup=22 orphan=0 **callsWithoutResult=0** | n/a（未实现，留配置位） |

  两列同值的原因是诚实的：两个真实会话 `callsWithoutResult` 都是 0，expiry 在这些样本里
  一次都不会触发 deny —— 它防的是中断/截断/fork 丢事件，触发面由合成事件单测覆盖。
  「误卸重开次数」基线脚本不测运行时行为（需运行期埋点），未列入上表。

### 变更：`chain` 收窄到「上一轮」（过期保护不再被全历史 chain 吃掉）

- 病灶：`chain` 原本是**全历史**（`callTurn > 0` 即入链）。`pendingExpiryTurns` 让调用在驻留期后从 `pending` 移除，但结果永远不回来的工具随即落进 `chain` 继续 keep —— `drop` 一个工具都没变，过期等于没发生（旧 T7b 之所以绿，是因为它手写 `chain: []`，绕过了生产链路）。
- 改法：`collectHistory` 的入链条件改成 `turn - callTurn <= chainTurns`（`chainTurns` 默认 1）。清理跑在每轮第一个 `agent/pre-step`，此刻本轮 `tool/call` 尚未发生，「同一轮内不拆断」物理上做不到；`<= 2` 与 `<= 1` 在默认 `lookbackTurns: 5` / `dropThreshold: 0.3` 下无差别（非 core 工具 `0.5 × (1 - age/6) >= 0.3` 即 `age <= 2.4`，age 0/1/2 本来就靠分数留），纯冗余，故取 1。`turn <= 0`（轮次未知）时退回全历史，宁可少删也不误删。
- 测试：`tests/history.test.mjs` 的 T7b 改喂生产链路（`chain: inflight.chain` / `chain: expired.chain`），旧实现下是红灯、`reason` 从 `inflight` 变 `chain`；新增 T8/T8b/T8c，用 F2 fixture 的轮次实跑核对「`read` 已出链 + 分数 0.0833（阈值 0.15）」与「`todo_write` 仍在链里、按 chain 保留（分数 0.4167 不参与裁定，`coreGrace` 只是出链后的兜底）」。
- F2 拆分：F2a「上一轮用过的 core 不被误杀」、F2b「5 轮前用过、已出链的 core 被清」—— 不再用一条 4/4 断言编码「用过一次永久免死」。
- 冗余写成契约：`chain` 在默认参数下与分数判定等价（窗口只覆盖 age 0/1，而这两档分数本来就过阈值），新增 T9/T9b/T9c —— `chainTurns: 0` 与默认 1 的 keep/drop 集合相同、仅 `reason` 从 `chain` 变成分数或 `core-grace`；集合比较用 `Set.size` + 逐元素 `has`，不排序拼串，避免把「工具名不含分隔符」写成隐性前提。README 同步写明 `chain` 真正生效的区间（`dropThreshold > 0.4167` 或 `lookbackTurns < 2`），并如实标注 `pendingExpiryTurns` 在真实会话里触发 0 次、只能证明不误伤。

### 新增：未回调用驻留期（`cleanup.pendingExpiryTurns`）

- 病灶：`tool/call` 有、`tool/result` 永远没有（回合中断、agent 被 kill、落盘截断）时，
  `opened` 里的记录再也清不掉 → 该工具被 `inflight` **永久** pin 住，此后每轮都卸不掉；
  而且指标上看不出来，因为它每轮都算「在用」，死 schema 占比反而变小。
- 改法：新增配置 `cleanup.pendingExpiryTurns`（默认 2 轮，`0` = 旧行为）。驻留期 =「发出轮 + 下一轮」
  仍按在飞处理，超过就退出保护、交回打分判定（`usage` 的时间衰减照旧兜底），并打
  `dsh-tool-toggle: inflight expired turn=… count=… names=…` 让撤销可见。
  轮次不可知（`turn<=0` / `call.turn<=0`）时保守保留，不误杀真的在飞的调用。
- 编号口径：`tool/call.turn` → `payload.turn` → `lastUsedTurn` 是同一套编号，`state.turns` 不参与
  消费期判定；fork 会话不重编号（`callsSample.turn` 与 `payload.turn` 同源，R7 直接断言）。
- 抽出 `src/history.ts`（`collectHistory()` 纯函数 + `textOfEvent()`）；`src/index.ts` 只留
  log 缩短交叉校验（`session.log shrank`）与 cursor 推进。
- 验收：新增 `tests/history.test.mjs`（T1–T7b，20/20）；`tests/cleanup.test.mjs` 加 G3/G4 装配级断言
  （发出轮无 `inflight expired`、过期轮有）；`tests/real-session-baseline.test.mjs` 加 R7/R7b
  （每个 `callsSample.turn` 都落在 `turn/start` 集合内；`resultSeq` 恒等于该 callId 的最小 result seq
  且早于 `rewriteSeq`）。`npm test` 全绿（44 / 20 / 36 / 20 / 10 / 19）。
- 顺手修掉 `tests/cleanup.test.mjs` 的 fixture bug：`logOf` 里 call 用 `${call.name}-${seq}`（`seq++` 之后）、
  result 用再递增一次的 seq，两边永远配不上对 → 每个调用都被当成「未回」，装配断言此前建立在
  「全部在飞」的假前提上。
- 已知未改：`chain` 仍按全历史累积（`callTurn > 0` 即入链，不按轮过滤），用过的工具因此长期免死，
  时间衰减只对「从没调用过」的工具生效。收窄语义会改变清理结果，留作独立改动。

### 新增：真实会话基线重建（`npm run tools:baseline`）

- 从落盘会话的 `request/header` 事件重建「当时真正发出的工具定义」基线，输出与
  `diagnostics/tool-usage.jsonl` 同构；`callCounts` / `calledThisTurn` 从 `tool/call` 补。
- 口径两列：`toolDefinitionTokens`（全量，模型真实支付）与 `deadSchemaDenominator`
  （剔除 `SELF_TOOLS`，死 schema 占比只用它）。`turnSource` 列让每行 `turn` 来源可审计。
- `turn` 只用日志自带的原始编号：fork 会话照原样不重编号；header 早于首个 `turn/start`
  时取首轮编号并留痕。`callsSample` 区分 `resultSeq`（首次到达）与 `rewriteSeq`（折叠重写）。
- 无宿主依赖（`src/constants.ts` 零 import），可在裸 Node ≥22.18 里跑。


### 修复：会话中途接入的工具永久不可见（known → allow 同步）

- 病灶：`compile()` 用实时 `knownOf()` 算 allow，但 `restrict({ allow })` 是施加时刻的快照。
  MCP 在会话中途接入的工具不在旧 allow 里，`layers.every(layer => layer.admits(name))` 为假 →
  **面板能看见、模型永远拿不到**。配好的模式（`mcp_tool_*`、`group:re_a`）在工具出现前展开为空，
  之后也不会自动重展开。
- 改法：监听 `tools/change`（宿主零参数 emit，`dsh-tools/lib/index.js:411`）→ 微任务合并成一次冲刷
  → 每个活跃会话重算 allow；`allow.join('\u0000')` 签名未变则不重建 `restrict()`。
  冲刷期间到达的事件记 `pendingDirty` 并在本轮后补跑，自激幂等、不成环。
- 另：`SELF_TOOLS`（`tool_permission`/`tool_toggle`）不进清理候选、不进死 schema 分母。
- 验收：新增 `tests/known-sync.test.mjs`（H1–H7，8/8 通过），
  `npm run verify` 全绿（44/20/34/8）；43 次 `tools/change` → `flushes=2 viewCalls=4 rebuilt=2`
  （2 个会话），不是 43×2。

### 阶段二补强：长会话可观测性与降级可见性

- `readHistory()` 新增 `session.log` 裁剪交叉校验：宿主 `Session.log` 目前是 append-only 私有数组
  （`dsh-session/lib/index.js:1401` 的 `log = []`、`:1489` 的 `this.log.push(...)`，全库无 splice/pop/trim），
  但若未来换成定长缓冲，尾部 seq 会小于已记游标 → 此时打
  `dsh-tool-toggle: session.log shrank (cursor=… tail=…), assuming a trimmed buffer; resetting cursor and rescanning`
  并重置游标重扫，避免「已发出未回」的调用被漏扫（pending 依赖它）。
- `runCleanup` 里 `tools.schemas()` 抛错时不再静默降级：打
  `dsh-tool-toggle: schemas() failed in cleanup, falling back to name-only matching: …`，
  保持 fail-open（照常清理、不打断回合），但让「只剩名字匹配 → 清理偏激进」这件事可见。
- README 补充 `coreTools` 与 `cleanup.protect` 的语义差别：前者受 `coreGrace` 宽松阈值约束、长期不用仍会被清，
  后者走 `pinned` 规则永不卸载。

### 阶段二修正：默认配置直接达标（死 schema 0.00%）

- **默认值调整（破坏性默认变更）**：`coreTools` 从 12 个收紧到 4 个（`read / edit / todo_write / skill`），
  `cleanup.protectCore` 从 `true` 改为 **`false`**，新增 `cleanup.coreGrace`（默认 `0.5`）。
  原因：core 全常开时「本会话用不到的基础工具」是结构性死 schema——实测 fixture 39.87%、真实会话 59.96%，
  与「关得更准」的目标相悖；旧默认下 ≤5% 只有手工改 `protectCore:false` 才成立，等于硬指标靠调参，
  不算达标。
- `planCleanup()` 语义随之细化：`protectCore:true` 时 core 短路豁免（reason `core`）；
  默认情况 core 不豁免，只按 `dropThreshold × coreGrace` 的宽松阈值判定（保留时 reason `core-grace`），
  用过一次的 core 在 `lookbackTurns` 窗口内稳留，从没用的才清。
- fixture 断言改为**按默认配置**验收硬指标（`F1` 死 schema ≤5%，实测 0.00% = 0/357 token），
  并把旧默认作为对照量化（`F3`：12 core + protectCore:true = 39.87%），`A2b` 断言默认下没在用的 core 会被清。
- `scripts/cleanup-projection.mjs` 改为对照「v0.3 默认」与「旧默认」两行，真实会话复跑：37,400 → 1,497 token（96.00%），
  死 schema 96.00% → 0.00%。

### 阶段二：每轮强制清理（取代「模型自主关闭」）

- 新增 `cleanup` 配置（`enabled` 默认 `true`、`lookbackTurns` 5、`dropThreshold` 0.35、`protect` 空、`protectCore` true），
  配置缺失或非法时回退默认并记 `dsh-tool-toggle:` 前缀日志，插件不因配置挂掉。
- 新增 `src/cleanup.ts`：纯函数 `planCleanup()`（确定性，不读 wall clock / 不用随机数），
  打分 `0.5 × 词面重合 + 0.5 × 时间衰减`，`recency = 1 − age/(lookbackTurns+1)`；
  query 里出现完整工具名直接记满，避免中文长问句把标识符命中摊薄。
- 保护规则按 `core > pinned > explicit > inflight > chain > 分数` 顺序判定：核心工具、
  `cleanup.protect` / 会话级 `on`（pin）、本轮点名的工具、已发未回的 `tool/call`、本轮已跑过的调用链都不会被卸载。
- 每轮 `agent/pre-step` 清理一次（同一 turn 只算一次），只写 `state.forceDenied` 不碰用户策略；
  会话级 `on` 同时写 `pinned`，`{action:"list"}` 新增 `released[]` 供面板同步，避免「面板开着、实际没注入」。
- 清理异常 **fail-open**：`ctx.logger.warn('dsh-tool-toggle: cleanup failed, keeping tool set unchanged: …')`，
  集合不变、回合照常结束、不重复执行。
- 修复：`tool_permission` 的 `output.schema` 里 `gate.current / gate.currentText` 用了 `type: ['string','null']`，
  宿主 schema 校验器不支持 type 数组，导致插件加载失败（`unsupported JSON schema: ... type arrays are not supported`）。
  改为不声明这两个字段（`additionalProperties: true`，运行期仍返回，值可为 `null`）。
- 编译期收紧：`compile()` 永远放行 `tool_permission` / `tool_toggle`，清理再狠也不会把开关工具本身关掉。
- 新增 `tests/cleanup.test.mjs`（31 项断言：纯函数确定性、五类保护、面板一致、fail-open、每轮只清一次、fixture 硬指标）；
  `npm test` 现在串跑 gate / diagnostics / cleanup 三套。新增 `tests/fixtures.mjs` 统一 20 工具 / 5 轮 / 12 个死 schema 的 fixture。
- 新增 `scripts/cleanup-projection.mjs`（`npm run tools:projection`）：用阶段一的真实会话 JSONL 复跑对比，
  输出清理前/后 token、死 schema 占比（口径 A 保守 / 口径 B 激进）。

### 阶段一：诊断埋点（先量化，不动行为）

- 新增 `diagnostics` 配置（`enabled` 默认 `false`、`path` 默认 `diagnostics/tool-usage.jsonl`），
  也可用 `DSH_TOOL_TOGGLE_DIAG=1` 强制打开；关闭时**零额外开销**（不注册监听、不深拷贝 schema、不碰文件）。
- 每个 step 在工具定义组装完成后写一行 JSONL：`sessionId / turn / step / queryLen / queryHash`、
  `enabledTools[]`（每项含 `name` 与 `estimatedDefinitionTokens`）、`toolDefinitionTokens`、
  `calledThisTurn[]`、`callCountTotal`、`callCounts`、`estimator`。只存 query 的长度与哈希，不存原文。
- 新增 `src/tokenize.ts`：全仓唯一的 `estimateTokens()`（chars/4 向上取整，标识 `chars/4@1`），
  通过 `src/index.ts` 重新导出，测试与脚本共用同一口径。
- 新增 `scripts/tool-report.mjs`（`npm run tools:report`）：打印死 schema 列表、其 token 占比
  **与 5% 阈值并排判定**，工具定义 token 作为参考列；`--strict` 超阈值退出码 1，`--json` 出机器可读结果。
- 新增 `tests/fixture-diagnostics.mjs`（`npm run tools:fixture`）：20 工具 / 5 轮 / 12 个从未调用的固定 fixture。
- 构建链自愈：`scripts/build.sh` 找不到 `$CHECKOUT/node_modules/.bin/tsc` 时退到新增的
  `scripts/tsc.mjs`（`DSH_CHECKOUT` → 本地 → `~/.dsh/npm-cache/_npx` → PATH）；新增
  `src/types/cordis.d.ts` ambient 声明，使 `npm run check` 在只有运行时 asar 的机器上也能跑通。
- 新增脚本 `check` / `verify` / `tools:report` / `tools:fixture`；`build` 与 `test` 行为不变。
