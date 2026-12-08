# Changelog

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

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
