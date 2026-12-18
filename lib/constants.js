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
/**
 * 上下文管理工具（billion-context 等代理注册）：压缩/解压/检索/状态查询链路的基础设施。
 *
 * 为什么必须常驻放行：压缩提醒（nudge）与后台自动压缩都依赖「请求工具面里存在 compress」——
 * 隐藏它们会让代理判定 surface=off，提醒被 ARMED-SUPPRESSED 吞掉，压缩链路整体失明。
 * 与 SELF_TOOLS 同级处理：永远放行、不进清理候选、不进死 schema 分母。
 */
export const DEFAULT_CONTEXT_TOOLS = [
    'compress',
    'decompress',
    'search_context',
    'acp_status',
];
//# sourceMappingURL=constants.js.map