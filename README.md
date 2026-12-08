# dsh-tool-toggle（`tool_permission`）

DSH 会话内的**工具权限开关**：默认只暴露核心工具，其余按需打开——被隐藏的工具直接从请求 schema 里移除，省掉每轮的 schema token。

v0.2.0 起这层开关有了「每轮默认」语义：可以让某轮**临时**打开/禁止工具，轮末自动回收，不需要谁记得手动关回去。

## 两种作用域

| 作用域 | 声明方式 | 生命周期 |
| --- | --- | --- |
| 本轮（默认） | `scope:"turn"` | 只对这一轮生效，`agent/turn-stopping` / `status=idle` 时回收 |
| 会话 | `scope:"session"` | 一直生效，直到 `action:"reset"` |

再加一层**会话默认策略**（`action:"policy"`）：`allow` / `deny` 里写工具名或前缀模式，每轮开局都按它算，无需重复声明。优先级：**禁止 > 允许 > 核心工具**。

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

## 配置

```yaml
coreTools: [read, write, edit, ops_bash, ...]   # 每轮永远放行的核心工具
defaultAllow: []                                # 会话默认允许（模式）
defaultDeny: []                                 # 会话默认禁止（模式），优先于 allow
turnScoped: true                                # true = 临时开关轮末回收
groups: { web: [...], browser: [...], ... }     # 分组名 → 工具名列表
enabled: true
gate: { enabled: true, limit: 5, showInUi: true }  # 群消息门禁（可选）
```

## 兼容

`tool_toggle` 仍然可用，是 `tool_permission` 的别名（同一实现）。旧调用 `{action:"on", group:"web"}` 现在默认按**本轮**生效；要维持旧的常驻行为，显式传 `scope:"session"`。

## 构建

```bash
DSH_CHECKOUT=<checkout> bash scripts/build.sh   # tsc 编译 src → lib
node tests/gate.test.mjs                        # 44 项断言
```
