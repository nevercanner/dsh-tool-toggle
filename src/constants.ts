/**
 * 零依赖常量模块：不 import 任何 peerDependency（cordis / schemastery 等），
 * 因此 `node scripts/*.mjs` 在没有宿主运行时的裸 Node 里也能安全加载。
 *
 * 为什么单独成文件：`scripts/real-session-baseline.mjs` 需要和 diagnostics 用同一份
 * 「内部开关工具」名单来做分母口径。名单本体已移到声明式目录 `tool-catalog.ts`，
 * 这里只做再导出，主程序不再内联任何工具名字面量列表。
 */

/** 插件自带的开关工具：不代表用户业务能力，不进 diagnostics 的分母。 */
export { SELF_TOOLS } from './tool-catalog.js';

/**
 * 上下文管理工具（billion-context 等代理注册）：压缩/解压/检索/状态查询链路的基础设施。
 * 与 SELF_TOOLS 同级处理：永远放行、不进清理候选、不进死 schema 分母。
 */
export { DEFAULT_CONTEXT_TOOLS } from './tool-catalog.js';

/** 声明式目录的其余导出（默认分组、启发式元数据等），保持单点定义。 */
export {
  DEFAULT_GROUPS,
  BUILTIN_TOOL_METADATA,
  mergeToolTrait,
  DEFAULT_CORE_CANDIDATES,
  DEFAULT_BASIC_TOOL_EXACT,
  DEFAULT_BASIC_TOOL_PREFIX,
  DEFAULT_AUTOPICK_EXCLUDE_EXACT,
  DEFAULT_AUTOPICK_EXCLUDE_PREFIX,
  DEFAULT_AUTOPICK_LIMIT,
  DEFAULT_OWN_LAYER_PREFIXES,
} from './tool-catalog.js';
export type { ToolTrait, ToolRole } from './tool-catalog.js';
