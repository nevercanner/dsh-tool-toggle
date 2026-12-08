/**
 * 零依赖常量模块：不 import 任何 peerDependency（cordis / schemastery 等），
 * 因此 `node scripts/*.mjs` 在没有宿主运行时的裸 Node 里也能安全加载。
 *
 * 为什么单独成文件：`scripts/real-session-baseline.mjs` 需要和 diagnostics 用同一份
 * 「内部开关工具」名单来做分母口径；如果它 import `lib/index.js`，会连带拉起 cordis
 * 等 peer 依赖 —— 在装了插件的宿主里没事，在裸环境里会启动失败。
 */
/** 插件自带的开关工具：不代表用户业务能力，不进 diagnostics 的分母。 */
export const SELF_TOOLS = ['tool_permission', 'tool_toggle'];
//# sourceMappingURL=constants.js.map