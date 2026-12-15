/**
 * schema token 增量缓存 —— LRU（默认容量 64），键为 allow.join('\u0000')，
 * 值为 { tokenEstimate, schemaHash }。
 *
 * 动机：compile() 每次 allow 变化都要对放行工具的 schema 做逐工具 token 估算
 * （tokensOfDefinition：每个定义一次 JSON.stringify + chars/4）。allow 集合在
 * 稳定会话里反复回到同一批工具，重复估算纯属浪费。
 *
 * 两道闸：
 *  1. key = allow.join('\u0000')：allow 变了必然 miss（allow 签名在 applyTo 里
 *     本来就要算，缓存键零额外成本）；
 *  2. schemaHash = projectToolSchema 输出的稳定哈希（排序键后 sha256）：
 *     allow 没变但 schema 内容变了（MCP 工具改了描述、插件重注册）时必须重算，
 *     否则报告里的 token 是旧的。
 *
 * 纯数据结构 + 纯哈希：无 ctx、无 wall clock、无随机；同输入同输出。
 */
import { createHash } from 'node:crypto';
import { tokensOfDefinition } from './diagnostics.js';
/** 默认容量：allow 签名种类在稳定会话里远小于 64，够用且不常驻内存 */
export const SCHEMA_CACHE_CAPACITY = 64;
/** 简单 LRU：Map 保插入序，get/set 命中时先删再插移到尾部，超容量删首 */
export function createSchemaCache(capacity = SCHEMA_CACHE_CAPACITY) {
    const limit = Math.max(1, Math.floor(Number(capacity) || SCHEMA_CACHE_CAPACITY));
    const map = new Map();
    return {
        capacity: limit,
        get size() {
            return map.size;
        },
        get(key, currentSchemaHash) {
            const entry = map.get(key);
            if (!entry)
                return undefined;
            if (currentSchemaHash !== undefined && entry.schemaHash !== currentSchemaHash) {
                // schema 内容变了：视为 miss，调用方重算后 set 会覆盖旧值
                return undefined;
            }
            // 命中：移到尾部（最近使用）
            map.delete(key);
            map.set(key, entry);
            return entry;
        },
        set(key, entry) {
            if (map.has(key))
                map.delete(key);
            map.set(key, entry);
            while (map.size > limit) {
                const oldest = map.keys().next().value;
                if (oldest === undefined)
                    break;
                map.delete(oldest);
            }
        },
        delete(key) {
            map.delete(key);
        },
        clear() {
            map.clear();
        },
    };
}
/** 投影成稳定形状：键排序后序列化（描述/参数顺序不影响哈希） */
export function projectToolSchema(definition) {
    const project = {
        name: String(definition?.name ?? ''),
        description: definition?.description ?? '',
        parameters: definition?.parameters ?? '',
    };
    // 排序键：Object.keys 天然按插入序，这里显式排序保证跨实现的稳定性
    const sorted = {};
    for (const key of Object.keys(project).sort())
        sorted[key] = project[key];
    return sorted;
}
/** schema 内容的稳定哈希（sha256 前 16 位）：projectToolSchema 输出序列化后取哈希 */
export function stableSchemaHash(definitions) {
    const projected = (Array.isArray(definitions) ? definitions : [])
        .filter((definition) => definition && typeof definition === 'object')
        .map((definition) => projectToolSchema(definition))
        // 定义按名字排序：数组顺序是宿主实现细节，不该影响哈希
        .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    const text = JSON.stringify(projected);
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
}
/** 逐工具估算（口径与 diagnostics 一致）：name → estimatedDefinitionTokens */
export function estimateToolTokens(definitions) {
    const out = {};
    for (const definition of Array.isArray(definitions) ? definitions : []) {
        if (!definition || typeof definition !== 'object')
            continue;
        const name = String(definition?.name ?? '');
        if (name === '')
            continue;
        const entry = tokensOfDefinition(definition);
        out[name] = entry.estimatedDefinitionTokens;
    }
    return out;
}
//# sourceMappingURL=schema-cache.js.map