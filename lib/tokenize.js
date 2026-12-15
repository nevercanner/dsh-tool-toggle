/**
 * 全仓唯一的 token 估算实现。
 *
 * 为什么只有一个：报告里的「定义 token」「死 schema 占比」必须与基线同口径，
 * 多个估算器会让数字对不上。测试与脚本一律从这里 import。
 *
 * 口径（v0.6.0 起按脚本分类，替代旧的纯 chars/4）：
 *  - CJK（汉字）按 1.5 token/字 —— 中文真实密度约为 ASCII 的 6 倍，
 *    chars/4 会把中文-heavy 的 schema 系统性低估（真实会话中文描述大量存在）；
 *  - ASCII 按 0.25 token/字 —— 与 chars/4 等价（4 字符 1 token），
 *    纯英文文本数字与旧口径完全一致（回归锚点）；
 *  - 混排按两类各自计数后加权求和（整数字符分类，无随机、无 wall clock）。
 *
 * 绝对值仍偏低（粗估），但中文会话的相对比较不再失真。
 */
/** 估算器标识，写进诊断 JSONL，报告据此拒绝混口径数据 */
export const TOKEN_ESTIMATOR = 'cjk1.5+ascii0.25@1';
/** CJK 统一表意文字区（含扩展 A、兼容表意） */
const CJK_RANGES = [
    [0x4e00, 0x9fff], // CJK 统一表意
    [0x3400, 0x4dbf], // 扩展 A
    [0xf900, 0xfaff], // 兼容表意
];
/** 该字符是否按 CJK 密度计（1.5 token/字） */
function isCjkChar(code) {
    for (const [start, end] of CJK_RANGES) {
        if (code >= start && code <= end)
            return true;
    }
    return false;
}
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
/** 按脚本分类计数：返回 [cjkCount, otherCount]（other 按 0.25 token/字） */
function classifyChars(text) {
    let cjk = 0;
    let other = 0;
    for (const char of text) {
        if (isCjkChar(char.charCodeAt(0)))
            cjk += 1;
        else
            other += 1;
    }
    return [cjk, other];
}
/**
 * 估算一段值占多少 token：CJK 1.5/字 + 其余 0.25/字，向上取整。
 * 纯函数：同输入同输出；null/undefined = 0。
 */
export function estimateTokens(value) {
    if (value === undefined || value === null)
        return 0;
    const text = toText(value);
    if (text.trim() === '')
        return 0; // 纯空白/空串：零信息，零 token（T5）
    const [cjk, other] = classifyChars(text);
    return Math.ceil(cjk * 1.5 + other * 0.25);
}
//# sourceMappingURL=tokenize.js.map