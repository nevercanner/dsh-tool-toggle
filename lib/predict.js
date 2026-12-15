/**
 * 预测式预热（predictive warmup）—— **纯函数**，同输入同输出，无 ctx / wall clock / 随机。
 *
 * 目标：在模型「开口要工具」之前，把大概率会用到的隐藏工具提前放进 allow。
 * 省的不是「这一轮」的 schema，而是「模型想到要调、却要先 tool_permission on 一次」
 * 往返的轮次成本 —— 预热工具自带租期（lease），到期未调用自动回收，
 * 回收复用运行期已有的每轮重算点（见 src/index.ts 的 pre-step 块），不新造回收路径。
 *
 * 三个信号按优先级（同一工具多信号命中取最高优先级）：
 *  a) query 意图关键词 → 工具名前缀映射（warmup.intentMap，可配置）
 *  b) 转移矩阵：callHistory 里 A→B 的共现（turn 差 ≤ 1），B 未 visible 时预开
 *  c) 会话阶段：turn ≤ 3 且工具池大时，预开 coreTools 候选集
 *
 * 候选宇宙（哪些工具有资格被预热）：
 *  - 显式给的 `pool`（运行期传「已知工具全表」）→ 优先用它，信号 a 才能命中从未用过的工具；
 *  - 没给 pool → 退回 callHistory 里出现过的工具 ∪ coreTools。
 * 「未 visible」= 不在 visibleTools（当前已放行）里 —— 已可见的工具没有预热价值。
 *
 * 硬约束：
 *  - 输出上限 maxWarmup，截断按（信号优先级, 分数降序, 名字升序）——确定性排序；
 *  - 入参防御性归一化：坏输入当空集处理，绝不抛（fail-open 在调用方）。
 */
/** 信号优先级：a > b > c（截断时先满足高优先级信号） */
const SIGNAL_ORDER = { a: 0, b: 1, c: 2 };
/** 模式匹配（与 index.ts matchesTool 同语义：精确 / 前缀_ / 前缀* / @scope） */
function matchesName(name, pattern) {
    if (typeof name !== 'string' || typeof pattern !== 'string')
        return false;
    if (pattern.endsWith('*'))
        return name.startsWith(pattern.slice(0, -1));
    if (pattern.endsWith('_'))
        return name.startsWith(pattern);
    if (pattern.startsWith('@'))
        return name.startsWith(pattern);
    return name === pattern;
}
/** 防御性归一：数组 → PredictTool[]；其余 → [] */
function normalizeTools(tools) {
    if (!Array.isArray(tools))
        return [];
    const out = [];
    for (const tool of tools) {
        if (!tool || typeof tool !== 'object')
            continue;
        const name = String(tool?.name ?? '');
        if (name !== '')
            out.push({ name, description: String(tool?.description ?? '') });
    }
    return out;
}
function normalizeCalls(calls) {
    if (!Array.isArray(calls))
        return [];
    const out = [];
    for (const call of calls) {
        if (!call || typeof call !== 'object')
            continue;
        const tool = String(call?.tool ?? '');
        const turn = Number(call?.turn);
        if (tool !== '' && Number.isFinite(turn))
            out.push({ tool, turn });
    }
    return out;
}
function normalizeIntentMap(map) {
    if (!map || typeof map !== 'object')
        return {};
    const out = {};
    for (const [key, value] of Object.entries(map)) {
        if (typeof key !== 'string' || key === '')
            continue;
        if (!Array.isArray(value))
            continue;
        const prefixes = value.filter((item) => typeof item === 'string' && item !== '');
        if (prefixes.length > 0)
            out[key] = prefixes;
    }
    return out;
}
/** 候选宇宙：显式 pool 优先；否则 callHistory 出现过的工具 */
function buildUniverse(pool, calls) {
    if (pool.length > 0)
        return pool;
    const seen = new Set();
    const out = [];
    for (const call of calls) {
        if (seen.has(call.tool))
            continue;
        seen.add(call.tool);
        out.push({ name: call.tool });
    }
    return out;
}
/** 信号 a：query 命中关键词 → 前缀匹配到的隐藏工具 */
function intentMatches(hidden, query, intentMap) {
    if (typeof query !== 'string' || query === '' || Object.keys(intentMap).length === 0)
        return [];
    const lowered = query.toLowerCase();
    const out = [];
    for (const tool of hidden) {
        const hits = [];
        for (const [keyword, prefixes] of Object.entries(intentMap)) {
            if (!lowered.includes(keyword.toLowerCase()))
                continue;
            if (prefixes.some((prefix) => matchesName(tool.name, prefix)))
                hits.push(keyword);
        }
        if (hits.length > 0)
            out.push({ tool, keywords: [...new Set(hits)].sort() });
    }
    return out;
}
/** 信号 b：A→B 共现计数（turn 差 ≤ 1）；返回候选工具 → {分数, 理由} */
function transitionMatches(universe, visible, calls, prior) {
    const observed = new Map();
    for (let i = 0; i < calls.length; i += 1) {
        const left = calls[i];
        if (!left || !left.tool)
            continue;
        for (let j = 0; j < calls.length; j += 1) {
            if (i === j)
                continue;
            const right = calls[j];
            if (!right || !right.tool || right.tool === left.tool)
                continue;
            if (Math.abs(Number(right.turn) - Number(left.turn)) > 1)
                continue;
            const inner = observed.get(left.tool) ?? new Map();
            inner.set(right.tool, (inner.get(right.tool) ?? 0) + 1);
            observed.set(left.tool, inner);
        }
    }
    // 先并先验、再并观测（先验是运行期增量维护的完整计数，观测是本轮窗口）
    const merged = new Map();
    const mergeInto = (source) => {
        if (!source)
            return;
        for (const [from, inner] of source) {
            const target = merged.get(from) ?? new Map();
            for (const [to, count] of inner)
                target.set(to, (target.get(to) ?? 0) + Number(count));
            merged.set(from, target);
        }
    };
    mergeInto(prior);
    mergeInto(observed);
    const out = new Map();
    for (const [from, inner] of merged) {
        for (const [to, count] of inner) {
            if (count <= 0)
                continue;
            if (visible.has(to) || !universe.has(to))
                continue;
            const existing = out.get(to);
            if (!existing || count > existing.score) {
                out.set(to, {
                    score: count,
                    reason: `transition:${from}→${to} 共现 ${count} 次（turn 差 ≤ 1）`,
                });
            }
        }
    }
    return out;
}
/** 信号 c：会话前期 + 大池子 → 预开 coreTools 候选集中不可见的 */
function phaseMatches(hidden, currentTurn, poolSize, coreTools, earlyTurns, bigPoolThreshold) {
    const out = new Map();
    if (!(currentTurn > 0 && currentTurn <= earlyTurns))
        return out;
    if (poolSize < bigPoolThreshold)
        return out;
    for (const tool of hidden) {
        if (coreTools.includes(tool.name)) {
            out.set(tool.name, `phase:会话前期 turn=${currentTurn} 且工具池 ${poolSize} 个（≥${bigPoolThreshold}），预开核心候选${tool.name}`);
        }
    }
    return out;
}
/**
 * 算一轮预热建议。
 *
 * @returns warmup（截断后）+ reasons；入参不合法时按空输入处理（不抛）
 */
export function predictWarmup(input, options = {}) {
    const visibleTools = normalizeTools(input?.visibleTools);
    const pool = normalizeTools(input?.pool);
    const calls = normalizeCalls(input?.callHistory);
    const query = typeof input?.currentQuery === 'string' ? input.currentQuery : '';
    const currentTurn = Number(input?.currentTurn) > 0 ? Number(input.currentTurn) : 0;
    const visible = new Set(visibleTools.map((tool) => tool.name));
    const universeTools = buildUniverse(pool, calls);
    const universe = new Set(universeTools.map((tool) => tool.name));
    const hidden = universeTools.filter((tool) => !visible.has(tool.name));
    const maxWarmup = Math.max(0, Math.floor(Number(options?.maxWarmup ?? 3)));
    const intentMap = normalizeIntentMap(options?.intentMap);
    const useTransition = options?.useTransition !== false;
    const coreTools = Array.isArray(options?.coreTools)
        ? options.coreTools.filter((name) => typeof name === 'string' && name !== '')
        : [];
    const earlyTurns = Math.max(1, Number(options?.earlyTurns ?? 3));
    const bigPoolThreshold = Math.max(1, Number(options?.bigPoolThreshold ?? 20));
    const scored = [];
    // a) 意图关键词
    for (const hit of intentMatches(hidden, query, intentMap)) {
        scored.push({
            name: hit.tool.name,
            signal: 'a',
            score: hit.keywords.length,
            reason: `intent:query 命中关键词「${hit.keywords.join('、')}」→ 前缀匹配 ${hit.tool.name}`,
        });
    }
    // b) 转移矩阵
    if (useTransition) {
        for (const [name, info] of transitionMatches(universe, visible, calls, input?.transitionCounts)) {
            scored.push({ name, signal: 'b', score: info.score, reason: info.reason });
        }
    }
    // c) 会话阶段
    for (const [name, reason] of phaseMatches(hidden, currentTurn, universeTools.length, coreTools, earlyTurns, bigPoolThreshold)) {
        scored.push({ name, signal: 'c', score: 1, reason });
    }
    // 确定性排序：信号优先级 → 分数降序 → 名字升序；同名多信号取最高优先级（同分取先出现者）
    const best = new Map();
    for (const item of scored) {
        const existing = best.get(item.name);
        if (!existing) {
            best.set(item.name, { signal: item.signal, score: item.score, reason: item.reason });
            continue;
        }
        if (SIGNAL_ORDER[item.signal] < SIGNAL_ORDER[existing.signal]) {
            best.set(item.name, { signal: item.signal, score: item.score, reason: item.reason });
        }
        else if (SIGNAL_ORDER[item.signal] === SIGNAL_ORDER[existing.signal] && item.score > existing.score) {
            best.set(item.name, { signal: item.signal, score: item.score, reason: item.reason });
        }
    }
    const ordered = [...best.entries()]
        .sort((left, right) => {
        const bySignal = SIGNAL_ORDER[left[1].signal] - SIGNAL_ORDER[right[1].signal];
        if (bySignal !== 0)
            return bySignal;
        if (right[1].score !== left[1].score)
            return right[1].score - left[1].score;
        return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
    })
        .slice(0, Math.max(0, maxWarmup));
    const reasons = {};
    for (const [name, info] of ordered)
        reasons[name] = info.reason;
    return { warmup: ordered.map(([name]) => name), reasons };
}
//# sourceMappingURL=predict.js.map