/**
 * 诊断埋点：把「每次请求组装完成的工具定义」按行记进 JSONL。
 *
 * 设计约束（都来自任务书）：
 *  - 关闭时零额外开销：调用方在 disabled 时**根本不构造**本模块的实例，
 *    也不做 schema 深拷贝/序列化（构造点在 src/index.ts 的 apply 里）。
 *  - 只存 query 的长度与哈希，不存原文。
 *  - 估算函数只有 `estimateTokens()` 一个（见 src/tokenize.ts），标识写进每条记录。
 *  - 写失败不抛：一条 warn，之后不再重试，避免每轮刷屏。
 *
 * 记录口径说明（很重要，报告按它算占比）：
 *  `enabledTools` = 本步真正进入模型请求的定义集合（宿主 `tools.schemas(agent)`），
 *  与 `restrict()` 过滤后的 `view().visible` 同源；`estimatedDefinitionTokens`
 *  是对 `{name, description, parameters}` 这个模型可见投影做的 chars/4 估算。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { estimateTokens, TOKEN_ESTIMATOR } from './tokenize.js';
/** JSONL schema 版本（31：字段演进时消费方 tool-report 按版本分支；未知版本按 1 处理） */
export const SCHEMA_VERSION = 1;
export function createDiagnostics(options) {
    const { path, warn } = options;
    const now = options.now ?? (() => Date.now());
    let ready = false;
    let broken = false;
    let written = 0;
    const ensureDir = () => {
        if (ready)
            return;
        mkdirSync(dirname(path), { recursive: true });
        ready = true;
    };
    return {
        path,
        resolvedPath: () => path,
        count: () => written,
        record(entry) {
            if (broken)
                return;
            try {
                ensureDir();
                const line = JSON.stringify({ ...entry, ts: now(), estimator: TOKEN_ESTIMATOR });
                appendFileSync(path, `${line}\n`, 'utf8');
                written += 1;
            }
            catch (error) {
                broken = true;
                warn(`写入诊断 JSONL 失败，已停止埋点：${String(error)}`);
            }
        },
    };
}
/** 把工具定义投影估算成条目（供 index.ts 与测试共用，保证口径一致） */
export function tokensOfDefinition(definition) {
    return {
        name: definition.name,
        estimatedDefinitionTokens: estimateTokens({
            name: definition.name,
            description: definition.description,
            parameters: definition.parameters,
        }),
    };
}
//# sourceMappingURL=diagnostics.js.map