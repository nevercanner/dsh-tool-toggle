# 交接：dsh-tool-toggle 适配 DSH 0.3.0（tools.view → visible/names）

> **状态横幅（2026-12-15 补充）**：本文档是 2026-12-13 会话的历史交接记录。
> 其「下一会话要做的」清单已全部完成——0.3.0 适配早已发布（v0.5.19 起），
> 运行时实测通过；后续又发了 v0.5.22（lib 入库）、v0.5.23（工具图段注入修复）。
> 当前版本以 GitHub Releases 为准。保留本文仅作 0.3.0 迁移过程存档。

> 生成时间：2026-12-13 17:42 · 会话 lead（root agent）
> 仓库：`D:\桌面\_audit\repos\dsh-tool-toggle`（github: nevercanner/dsh-tool-toggle，v0.5.18）
> 状态：**代码与测试全部完成并通过（226/226），只剩运行时重载与实测验证**

## 一、背景（为什么改）

DSH 从 0.2.2-rc.5 升到 0.3.0-rc.1 后，`ctx.tools.view()` 被移除。旧 toggle 调用即抛
`TypeError: ctx.tools.view is not a function`，冒泡成 `gateway/internal. failed to create session`，会话不可用。WorkBuddy 报告（`C:\Users\HUAWEI\WorkBuddy\2026-12-13-12-14-29\output\cdfa56fc-...\stage3\DSH升级失败定位与修复报告.docx`）曾用可选链打补丁，能启动但**工具可见性过滤完全失效**（visible/known 永远是空集）。

从 `D:\deepseek\resources\app.asar`（243,496,048 B）挖出的 0.3.0 真实接口（tools 服务 lib 实现，偏移约 155248126 起）：

```js
visible(scope) → Map<name, candidate>        // 该 scope 实际可见的工具
names(scope)   → { restrictable: Set, known: Set }
                  restrictable = inheritedLayers.flatMap(l => l.names())  // 可被 restrict 命名
                  known        = restrictable ∪ own.names()               // 工具全表
restrict({allow}) → const known = this.names(scope).restrictable;
                    const unknown = (allow ?? []).filter(n => !known.has(n));
                    if (unknown.length) throw new Error(...)               // 未知名直接抛
```

**关键约束：滤除必须用 `restrictable`，不能用 `known`。** 用 known 会把 own 层（toggle 自己注册的
`tool_toggle`/`tool_permission` = SELF_TOOLS）当合法名传进去 → restrict 抛错 → applyTo 吞掉 →
整块 allow 失效（"打开分组没反应"）。app.asar 里 `tools.view` 零命中、`restrictableNames` 零命中。

## 二、本会话已完成（全部落盘）

1. **`src/index.ts`**（源）：
   - 新增类型 `ToolVisibilityNames = { known: Set<string>; restrictable: Set<string> }`，
     `ToolsService` 加 `visible?(scope)` / `names?(scope)`，`schemas?` 改可选。
   - 新增三个模块级辅助函数（src/index.ts:321/336/349 附近）：`visibleNamesOf`、`knownNamesOf`、
     `restrictableNamesOf`——全部「可选调用 + try/catch」，缺接口退化为空集/undefined，
     观测失败不连带打掉收窄。
   - 6 处调用点迁移：expandGroup、knownOf、pickCore、compile 的 restrictable 闭包、诊断块。
   - 校验：src 里 `ctx.tools.view` 只剩注释说明。

2. **`lib/index.js`（产物）**：**没有手改**，跑 `node scripts/tsc.mjs -p tsconfig.json`
   从 src 重新构建（产物 64,651 B）。三个函数由 tsc emit，调用点位置正确。
   教训（上一轮事故）：手改 bundle 只换调用点不补定义 → `ReferenceError: restrictableNamesOf
   is not defined` → fatal uncaught exception → 应用起不来。**以后一律 build，不手改产物。**

3. **测试夹具迁移到 0.3.0 API**（旧夹具 mock 的是被删的 view()，是新实现拿不到数据的根因）：
   - `tests/gate.test.mjs`：根 `view:` → `names: () => ({known, restrictable})` + `visible: () => new Map()`
   - `tests/cleanup.test.mjs` 5 处：makeAgent 桩、根 ctx 桩、352/354 覆写、X2 的 origView 覆写。
     **根 restrictable 必须给 `CORE ∪ CATALOG`**（B1/E2 断言 allow == CORE；旧实现靠「根 view 没有
     restrictableNames → 滤除整段跳过」通过，新实现走 names() 必须显式给全）。
   - `tests/diagnostics.test.mjs`、`tests/fixture-diagnostics.mjs`：`view()` 拆成 `visible()`+`names()`。
   - `tests/known-sync.test.mjs`：`view(agent)` → `visible(agent)`/`names(agent)`；
     **补 `effect: (fn) => fn()`**（groupGate 的 ctx.effect 必需——这是存量夹具缺陷，与迁移无关）；
     H2 断言改读 `visible(agent)` 返回的 Map 本身。

4. **回归全绿（226/226）**：gate 52/52 · diagnostics 20/20 · cleanup 52/52 · history 30/30 ·
   expiry 15 · cleanup-matrix 7/7 · matrix-threshold 4/4 · known-sync 10/10 ·
   real-session-baseline 19/19 · graph 17/17。

5. **冒烟**（`smoke.cjs`，括号配对抽取三函数后 new Function 执行）：新宿主 visible/known/restrictable
   正确；老宿主（无 visible/names）降级为空集不抛；接口抛错被吞；半接口（无 visible）退回 names().known；
   无 tools 全空。整包 `import('file:///.../lib/index.js')` 成功。

## 三、下一会话要做的（按顺序）

1. `dev_plugin_status`：确认 dsh-tool-toggle 当前加载路径（历史加载过 `D:/桌面/_audit/repos/dsh-tool-toggle`）。
2. 重载：`dev_reload_package`（或 `dev_uninject_plugin match=dsh-tool-toggle` → `dev_inject_plugin dir=D:\桌面\_audit\repos\dsh-tool-toggle`）。
3. **实测验收**（这是"做完"的标准，不是测试全绿）：
   - `tool_toggle list`：visible/hidden 应出现**真实工具名**（不再是空集）；
   - 开一个分组（如 `group:browser` 或 `dsh_browser_` 前缀）→ 下轮确认 restrict 生效；
   - 确认 `tool_permission`/`tool_toggle` 恒在 allow（SELF_TOOLS 豁免）；
   - 确认 `tool_permission policy allow ["*"]` 后 `tool_toggle list` 的 known 数量与宿主一致。
4. **清理临时文件再提交**：`smoke.cjs`、`import-smoke.mjs`、`sync-toolview.py` 是本轮探针，
   按 AGENTS.md 纪律移到 `_diag/` 或删除，不进仓库。
5. **发布**（AGENTS.md 默认动作，改完就发）：`npm test` → commit（fix: 适配 0.3.0 tools
   可见性接口）→ 版本 0.5.18 → **0.5.19**（修 bug 升 patch）→ tag v0.5.19 → push main + tag →
   `gh release create v0.5.19`（中文 notes：病灶=0.3.0 移除 view() 致会话不可用/过滤失效；改法=
   迁到 visible()/names()，滤除用 restrictable；验证=226/226 + 运行时重载实测）。

## 四、环境事实（下一会话直接用）

- **node 绝对路径**：`C:\Users\HUAWEI\nvm\nodejs\node.exe`（v24.20.0）。cua/PowerShell 会话的
  PATH 可能没有 node，`where node` 找不到时用绝对路径。
- **C 盘写被拒**（CDRIVE_WRITE_BLOCKED）：脚本写 D 盘。交接文件因此落在仓库目录而非
  `C:\Users\HUAWEI\.dsh\dsh-context-bridge\handoffs`。
- **测试命令**：`cd D:\桌面\_audit\repos\dsh-tool-toggle; node tests\<file>.mjs`（逐个跑，
  npm test 的 pretest 会先跑 tsc）。
- **工具每轮回收**：`dev_*`/`pwsh`/`write` 等在请求发出时已固定，中途 `tool_permission on`
  要等下一轮才生效——需要它们时先开权限再发消息。
- **备份链**（都在仓库 lib/ 下）：
  - `lib/index.js.bak-20261213-toolview`：16:20 版（能启动但过滤失效，勿回退）
  - `lib/index.js.bak-20261213-presync`：用户 17:10 回退版（同失效）
  - `lib/index.js.bak-20261213-manual`：我手工同步版（功能对，但非构建产物，勿用）
  - 当前 `lib/index.js` = tsc 构建产物，与 src 一致，**以此为准**。
- **崩溃残留进程**已由用户清理（ID 14472/25184/25980/28444/29012/39168），无 crash 文件。

## 五、待办提醒

- 本会话的 nebula 记忆复盘未执行（nebula 工具不在本轮可见集）——下一会话收尾时补：
  `nebula add`（source=本会话标识，tags 如 `dsh-plugin/upgrade-030/tools-api`）+
  `nebula review_status complete`。
- 用户问过"任务台账"未登记：如需跨会话跟踪此修复，可建 task-ledger 条目（状态：代码完成待实测）。

## 六、追加发现（2026-12-13 18:45，dshmarket 排查）

- **dshmarket 1.69.0 不装配** = 版本太旧；已升到 1.88.1（node_modules 原地替换，
  旧版备份 `dshmarket.bak-20261213-180500`），重启后 loader entry `[active] dsh-market` 恢复，
  /dsh-market/* 路由挂载。**服务端 OK**。
- **UI 仍不可见**：市场 client half 依赖宿主服务 `settingsScope`
  （`ctx.inject(["settingsScope"], scoped => scoped.slots.inject("settings.plugin.item", ...))`）。
  DSH 0.3.0 的 app.asar 全量 node_modules 里 `settingsScope` **零命中**——服务被改名/重构。
  0.3.0 的 `dsh-client-ui-settings` 提供服务名 `settings`（slots 如 settings.general.item /
  settings.section 等）；且 0.3.0 新增 `dsh-client-ui-plugin-manager` 与
  `dsh-client-ui-plugin-market`——**宿主自带插件市场 UI**，社区市场的页签契约可能已迁移。
  Issue: dsh-market/dsh-market#1400（已提，含根因与验证路径）。
- **modlens 智谱限制**：glm-4v-flash 免费档 `max_tokens` 上限 1024（8192 被智谱 400 拒收），
  整页截图转录必截断。定向小问题可直连 API 读；完整读图需换大输出视觉模型。
  modlens 配置在 `C:\Users\HUAWEI\.modlens\config.json`（本环境 C 盘写被拒，需用户手改或授权）。
- **本会话记忆复盘仍未执行**：nebula/mem_* 工具均不在可见集；发现已写入本交接文档第六节
  兜底。下一会话有 nebula 时补记。
- **C 盘写被拒**是本环境常态（EPERM/CDRIVE_WRITE_BLOCKED）：gh 需带
  APPDATA+HTTPS_PROXY；git 提交需 -c user.name/email；C 盘文件改动走 edit 工具的
  sandbox_permissions 申请或让用户手改。
