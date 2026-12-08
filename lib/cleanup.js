/**
 * 每轮强制清理的**纯函数**（阶段二）。
 *
 * 为什么不用「模型自主关闭」：MemTool 的数据是 0–60% 有效，workflow 式强制判断是 90–94%，
 * 所以这里不询问模型，直接按「词面相关 + 时间衰减 + 保护规则」算出该卸谁。
 *
 * 三条硬性约束（都体现在签名里）：
 *  - **纯**：不给 wall clock、不给随机数、不改入参；同样输入必然同样输出。
 *  - **保护规则内建**：核心工具、显式 pin、本轮明确点名、已发出但未回结果的调用、
 *    同链后续调用，一律不进入 `drop`。调用方拿到 `drop` 直接写 `forceDenied` 即可，
 *    compile() 不需要知道清理逻辑的存在。
 *  - **可解释**：每个决定都带 reason 与 score，报告与单测直接断言它们。
 */
/** 英文停用词：只影响词面重合的噪声，不影响语义判定 */
const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then',
    'tool', 'tools', 'use', 'using', 'used', 'need', 'needs', 'want', 'wants',
    'please', 'help', 'make', 'get', 'set', 'run', 'code', 'file', 'files',
]);
const CJK_RUN = /[\u4e00-\u9fff]+/g;
const LATIN = /[a-z0-9_]+/g;
/**
 * 分词：拉丁词按 `[a-z0-9_]` 切，中文取单字 + 相邻二字（二元组）。
 *
 * 中文不做分词是刻意的：没有依赖，也就没有不确定性；二元组足以让
 * 「浏览器」「截图」「子代理」这类词在工具名/描述里被命中。
 */
export function tokenize(text) {
    if (typeof text !== 'string' || text === '')
        return [];
    const lower = text.toLowerCase();
    const tokens = [];
    for (const word of lower.match(LATIN) ?? []) {
        if (word.length >= 2 && !STOP_WORDS.has(word))
            tokens.push(word);
    }
    for (const run of lower.match(CJK_RUN) ?? []) {
        for (let index = 0; index < run.length; index += 1) {
            tokens.push(run[index]);
            if (index + 1 < run.length)
                tokens.push(run.slice(index, index + 2));
        }
    }
    return tokens;
}
/** 时间衰减：本轮用过 = 1，超过窗口 = 0，中间线性 */
function recencyScore(turn, lastUsedTurn, lookbackTurns) {
    if (lastUsedTurn === undefined)
        return 0;
    const age = turn - lastUsedTurn;
    if (age <= 0)
        return 1;
    if (lookbackTurns <= 0)
        return 0;
    if (age > lookbackTurns)
        return 0;
    return 1 - age / (lookbackTurns + 1);
}
/** 词面重合：query 的去重 token 有多少比例出现在工具的 name + description 里 */
function lexicalScore(queryTokens, toolText) {
    if (queryTokens.length === 0)
        return 0;
    const toolTokens = new Set(tokenize(toolText));
    if (toolTokens.size === 0)
        return 0;
    let hits = 0;
    for (const token of queryTokens)
        if (toolTokens.has(token))
            hits += 1;
    // 分母封顶 6：query 越长，单个词命中的边际意义越小，避免长 query 全面保活
    return Math.min(1, hits / Math.min(6, queryTokens.length));
}
/**
 * 算一轮：返回该卸谁、该留谁、以及每个决定的原因。
 *
 * 保护规则优先于打分（顺序即优先级）：
 *   core > pinned > explicit > inflight > chain > 分数
 */
export function planCleanup(input) {
    const core = new Set(input.core);
    const pinned = new Set(input.pinned);
    const explicit = new Set(input.explicit);
    const pending = new Set(input.pending);
    const chain = new Set(input.chain);
    const queryTokens = tokenize(input.query);
    const loweredQuery = input.query.toLowerCase();
    const decisions = [];
    for (const candidate of input.candidates) {
        const usage = input.usage[candidate.name] ?? { count: 0 };
        const recency = recencyScore(input.turn, usage.lastUsedTurn, input.lookbackTurns);
        // 完整工具名出现在 query 里 = 最强信号（`用 dsh_browser_open 打开…` 这种），
        // 直接给满分；否则退回词面重合（中文按二元组，命中率分母封顶 6）
        const mentioned = candidate.name.length >= 4 && loweredQuery.includes(candidate.name.toLowerCase());
        const lexical = mentioned ? 1 : lexicalScore(queryTokens, `${candidate.name} ${candidate.description ?? ''}`);
        // 0.5/0.5：只看时间时，age=1 的工具得分 0.5*(1-1/6)=0.42，稳定高于默认阈值 0.30
        // —— 「上一两轮用过」的不会被立刻拆掉，只有连续更久没用才会掉线。
        const score = 0.5 * lexical + 0.5 * recency;
        const isCore = core.has(candidate.name);
        const rule = isCore && input.protectCore === true
            ? 'core'
            : pinned.has(candidate.name)
                ? 'pinned'
                : explicit.has(candidate.name)
                    ? 'explicit'
                    : pending.has(candidate.name)
                        ? 'inflight'
                        : chain.has(candidate.name)
                            ? 'chain'
                            : undefined;
        if (rule) {
            decisions.push({ name: candidate.name, score, lexical, recency, action: 'keep', reason: rule });
            continue;
        }
        // core 不豁免但更宽容：只需一半分数（默认）就能留，用过的更不用说；
        // 一直没用的 core 照样会被清 —— 这是「默认配置下死 schema ≤5%」的前提。
        const threshold = isCore ? input.dropThreshold * (input.coreGrace ?? 0.5) : input.dropThreshold;
        const relevant = score >= threshold;
        decisions.push({
            name: candidate.name,
            score,
            lexical,
            recency,
            action: relevant ? 'keep' : 'drop',
            reason: relevant ? (isCore ? 'core-grace' : 'relevant') : 'stale',
        });
    }
    // 排序保证输出稳定（候选顺序来自宿主，本函数不依赖它）
    decisions.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const drop = decisions.filter((decision) => decision.action === 'drop').map((decision) => decision.name);
    const keep = decisions.filter((decision) => decision.action === 'keep');
    return { drop, keep, decisions };
}
//# sourceMappingURL=cleanup.js.map