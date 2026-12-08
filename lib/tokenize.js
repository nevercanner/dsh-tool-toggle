/**
 * 全仓唯一的 token 估算实现。
 *
 * 为什么只有一个：报告里的「定义 token」「死 schema 占比」必须与 11k 基线同口径，
 * 多个估算器会让数字对不上。测试与脚本一律从这里 import。
 *
 * 口径：把值序列化成 JSON 文本（字符串直接取原文），按 chars/4 向上取整。
 * 这是粗估（中英混排会偏差 ±20%），但同一口径下比较大小与占比是稳定的。
 */
/** 估算器标识，写进诊断 JSONL，报告里做同口径校验 */
export const TOKEN_ESTIMATOR = 'chars/4@1';
/** 安全序列化：JSON.stringify 在循环引用/大对象上可能抛错，抛了就退化成 String() */
function toText(value) {
    if (typeof value === 'string')
        return value;
    try {
        const text = JSON.stringify(value);
        return text === undefined ? '' : text;
    }
    catch {
        return String(value);
    }
}
/** 估算一段值占多少 token（chars/4，向上取整） */
export function estimateTokens(value) {
    if (value === undefined || value === null)
        return 0;
    return Math.ceil(toText(value).length / 4);
}
//# sourceMappingURL=tokenize.js.map