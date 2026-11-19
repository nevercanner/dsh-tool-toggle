import z from '@deepseek-ai/schemastery';
export const name = '@dsh-external/dsh-tool-toggle';
export const inject = ['tools', 'agents'];
/** 这些工具永远放行（连 restrict 都不参与，省一次计算） */
const ALWAYS_VISIBLE = new Set(['run_code']);
/** 默认核心工具：不确定就留空的分类，工具名写全名 */
export const Config = z.object({
    /** 总开关：false 时本插件完全不生效（回归原始全量 schema） */
    enabled: z.boolean().default(true),
    /** 默认放行的工具名（未列出的工具默认隐藏） */
    coreTools: z
        .array(z.string())
        .default([
        'read',
        'write',
        'edit',
        'ops_read_files',
        'ops_grep',
        'ops_glob',
        'ops_bash',
        'ops_inspect_local_file',
        'todo_write',
        'working_directory',
        'skill',
        'ask_user_question',
    ]),
    /** 分组定义：group -> 工具名列表（tool_toggle 打开一组 = 放行这组） */
    groups: z
        .dict(z.array(z.string()))
        .default({
        rea: ['rea-mcp', '@deepseek-ai/dsh-mcp-client'],
        browser: ['dsh_browser_'],
        teams: ['agent_teams_'],
        mcp: ['mcp_connector_'],
        subagent: ['subagent', 'subagent_fork', 'send_message', 'list_agents', 'interrupt_agent'],
        web: ['web_search', 'web_fetch'],
        media: ['read_image', 'modlens_read_image', 'render_ui', 'validate_dsh_ui'],
        memory: ['hindsight_'],
        office: ['present'],
        jobs: ['ops_bash'],
    }),
    /**
     * 群消息门禁：同一 agent 内把群消息**串行化**，处理一条再接一条。
     *
     * 为什么需要：宿主 `Inbox.claim()` 会把 `next-step` 目标的消息在**同一轮**
     * 里整体取走（`claim(target,turn)` 取全部 nextStep），群内互发一密就被合并成
     * 一轮并发处理。门禁改为按 `next-turn` 投递 —— 运行时的 `claim` 对 nextTurn
     * 只取 1 条（`mutate('next-turn', 0, 1, ...)`），于是天然一条一轮、FIFO。
     */
    gate: z.object({
        /** 总开关：false 时完全不介入入站路径 */
        enabled: z.boolean().default(true),
        /** 队列上限（条）；达到上限后拒绝新消息并回执发送方，不丢不合并已排队消息 */
        limit: z.number().default(5),
        /** 是否把队列状态暴露给 UI（tool_toggle 输出 + groupGate 服务） */
        showInUi: z.boolean().default(true),
    }),
});
const MATCH_PREFIX = () => true;
/** 一个 group 的模式是否匹配某个工具名（支持精确名 / 前缀 / 通配 agent_teams_） */
function matchesTool(name, pattern) {
    if (pattern.endsWith('*'))
        return name.startsWith(pattern.slice(0, -1));
    if (pattern.endsWith('_'))
        return name.startsWith(pattern);
    if (pattern.startsWith('@'))
        return name.startsWith(pattern);
    return name === pattern;
}
export function apply(ctx, config) {
    if (!config.enabled) {
        ctx.logger?.info?.('[dsh-tool-toggle] disabled by config');
        return;
    }
    const states = new Map();
    // ── 群消息门禁（与 states 并列，互不干扰） ──
    const gates = new Map();
    const gateOf = (agentId) => {
        let gate = gates.get(agentId);
        if (!gate) {
            gate = { queue: [], seen: new Set(), seq: 0, receipts: [], bypassed: [] };
            gates.set(agentId, gate);
        }
        return gate;
    };
    const summarize = (text) => {
        const flat = text.replace(/\s+/g, ' ').trim();
        return flat.length <= 60 ? flat : `${flat.slice(0, 60)}…`;
    };
    /** 把门禁状态整理成只读视图 */
    const statusOf = (agentId) => {
        const gate = gates.get(agentId);
        return {
            enabled: config.gate.enabled,
            limit: config.gate.limit,
            current: gate?.current?.id ?? null,
            currentText: gate?.current ? summarize(gate.current.text) : null,
            queued: (gate?.queue ?? []).map((item) => ({
                id: item.id,
                from: item.from,
                text: summarize(item.text),
                at: item.at,
            })),
            length: gate?.queue.length ?? 0,
            receipts: (gate?.receipts ?? []).slice(-20),
            bypassed: (gate?.bypassed ?? []).slice(-10).map((item) => ({
                id: item.id,
                text: summarize(item.text),
                at: item.at,
            })),
        };
    };
    /**
     * 投递一条消息，并让它成为**单独的一轮**。
     *
     * 关键：`target` 用 `'next-turn'` 而不是 `'next-step'`。
     * 运行时的 `Inbox.claim(target, turn)` 对 nextStep 取**全部**、对 nextTurn 只取 1 条，
     * 所以 next-turn 才是"处理完一条才接下一条"的机制保证（FIFO 由 append 顺序给出）。
     */
    const deliver = (agentId, item) => {
        const agent = ctx.agents?.get?.(agentId);
        if (!agent || typeof agent.send !== 'function')
            return false;
        const message = {
            id: item.id,
            role: 'user',
            source: { kind: 'user', origin: 'dsh-tool-toggle:gate' },
            content: [{ type: 'text', text: item.text }],
        };
        try {
            agent.send(message, 'next-turn', true);
            return true;
        }
        catch (error) {
            ctx.logger?.warn?.(`[dsh-tool-toggle] gate deliver failed for ${agentId}: ${String(error)}`);
            return false;
        }
    };
    /** 处理下一条：busy 时不动作，保证串行 */
    const pump = (agentId) => {
        if (!config.gate.enabled)
            return;
        const gate = gateOf(agentId);
        if (gate.current)
            return;
        const next = gate.queue.shift();
        if (!next)
            return;
        gate.current = next;
        if (!deliver(agentId, next)) {
            // 投递失败：放回队首（不丢消息），稍后重试一次
            gate.queue.unshift(next);
            gate.current = undefined;
            if (gate.timer)
                clearTimeout(gate.timer);
            gate.timer = setTimeout(() => {
                gate.timer = undefined;
                pump(agentId);
            }, 250);
        }
    };
    /**
     * 收到一个入站群消息。
     *
     * 返回 accepted=false 表示**队列已满、这条没有入队**；调用方必须把它当作拒绝
     * （回执里的 detail 已包含"队列已满、消息未入队"、当前长度与上限）。
     * 已排队的消息顺序不变，也不会被覆盖或合并。
     */
    const enqueue = (agentId, input) => {
        const limit = config.gate.limit;
        if (!config.gate.enabled) {
            const item = {
                id: input.id ?? `gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                from: input.from ?? 'unknown',
                text: input.text,
                at: Date.now(),
                managed: false,
            };
            deliver(agentId, item);
            return { accepted: true, detail: '门禁未启用，直接投递', length: 0, limit };
        }
        const gate = gateOf(agentId);
        const id = input.id ?? `gate-${gate.seq + 1}-${Date.now()}`;
        // 去重：同一条消息重复入队不产生第二条（不是丢弃，是同一条只算一次）
        if (gate.seen.has(id) || gate.current?.id === id) {
            return { accepted: true, detail: '该消息已在队列或正在处理（未重复入队）', length: gate.queue.length, limit };
        }
        if (gate.queue.length >= limit) {
            const detail = `队列已满（${gate.queue.length}/${limit}），消息未入队`;
            gate.receipts.push({ at: Date.now(), accepted: false, detail, length: gate.queue.length, limit });
            if (gate.receipts.length > 20)
                gate.receipts.splice(0, gate.receipts.length - 20);
            return { accepted: false, detail, length: gate.queue.length, limit };
        }
        gate.seq += 1;
        const item = { id, from: input.from ?? 'unknown', text: input.text, at: Date.now(), managed: true };
        gate.seen.add(id);
        gate.queue.push(item);
        pump(agentId);
        const position = gate.current?.id === id ? 0 : gate.queue.findIndex((queued) => queued.id === id) + 1;
        return {
            accepted: true,
            detail: gate.current?.id === item.id ? '已入队并立即处理' : `已入队（第 ${position} 位）`,
            length: gate.queue.length,
            limit,
            position,
        };
    };
    /**
     * 一轮**真正结束**：清掉 current 并接下一条。
     *
     * 挂在 `agent/turn-stopping`（serial，语义是"这一轮马上关闭、模型不再欠回复"）——
     * 这是"本轮处理结束"最准确的等价点：此时该轮的 assistant 回复与工具调用都已收口，
     * 再投下一条才不会和上一轮抢同一轮上下文。
     * 另外用 `agent/status` 的 idle 作为兜底（reject/异常结束的轮不会走 turn-stopping）。
     */
    const finishTurn = (agentId) => {
        const gate = gates.get(agentId);
        if (!gate || !gate.current)
            return;
        gate.current = undefined;
        pump(agentId);
    };
    ctx.on('agent/turn-stopping', ({ agent }) => {
        if (agent)
            finishTurn(agent.id);
    });
    ctx.on('agent/status', (payload) => {
        if (payload?.agent && payload.status === 'idle')
            finishTurn(payload.agent.id);
    });
    /**
     * 旁路观测：不经门禁直接进 inbox 的消息，登记进 `bypassed`（仅展示）。
     *
     * `agent/inbox/inserted` 是消息**已经进了 inbox 之后**才发的事件（emit，后置），
     * 所以这里只能记录「这条没走门禁」，既不能拒绝、也不能改它在宿主队列里的位置。
     */
    ctx.on('agent/inbox/inserted', (payload) => {
        if (!config.gate.enabled || !config.gate.showInUi)
            return;
        const agentId = payload?.agent?.id;
        if (!agentId)
            return;
        const gate = gateOf(agentId);
        const raw = payload?.message;
        const id = String(raw?.id ?? '');
        // 门禁自己投递的那条不算旁路
        if (id !== '' && (gate.seen.has(id) || gate.current?.id === id))
            return;
        const text = Array.isArray(raw?.content)
            ? raw.content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => String(block.text))
                .join(' ')
            : '';
        gate.bypassed.push({
            id: id === '' ? `bypass-${Date.now()}-${gate.bypassed.length}` : id,
            from: 'bypass',
            text,
            at: Date.now(),
            managed: false,
        });
        if (gate.bypassed.length > 10)
            gate.bypassed.splice(0, gate.bypassed.length - 10);
        if (id !== '')
            gate.seen.add(id);
    });
    // 对外暴露：面板/其他插件读 `ctx.get('groupGate')`
    if (typeof ctx.provide === 'function') {
        ;
        ctx.provide('groupGate', {
            status: (agentId) => statusOf(agentId),
            enqueue,
            limit: () => config.gate.limit,
            enabled: () => config.gate.enabled,
        });
    }
    /** 解析 group 名 -> 工具名列表（把模式展开成 knownNames 里实际存在的名字） */
    const expandGroup = (agentId, group) => {
        const patterns = config.groups[group];
        if (!patterns)
            return [];
        const agent = ctx.agents?.get?.(agentId);
        const known = agent ? ctx.tools.view(agent).knownNames : new Set();
        const out = [];
        for (const name of known) {
            if (patterns.some((p) => matchesTool(name, p)))
                out.push(name);
        }
        return out;
    };
    const compile = (agentId, state) => {
        const allow = new Set(config.coreTools);
        for (const name of state.extra)
            allow.add(name);
        // 展开 extra 里可能存的分组标记，例如 "group:rea"
        for (const entry of state.extra) {
            if (!entry.startsWith('group:'))
                continue;
            allow.delete(entry);
            for (const n of expandGroup(agentId, entry.slice(6)))
                allow.add(n);
        }
        return [...allow].sort();
    };
    /** 对一个 agent 应用（或更新）restrict */
    const applyTo = (agentId) => {
        const state = states.get(agentId);
        if (!state)
            return;
        const allow = compile(agentId, state);
        const signature = allow.join('\u0000');
        if (state.applied === signature)
            return;
        state.dispose?.();
        state.dispose = undefined;
        const agent = ctx.agents?.get?.(agentId);
        if (!agent)
            return;
        try {
            state.dispose = agent.ctx.tools.restrict({ allow });
            state.applied = signature;
        }
        catch (error) {
            ctx.logger?.warn?.(`[dsh-tool-toggle] restrict failed for ${agentId}: ${String(error)}`);
        }
    };
    const stateOf = (agentId) => {
        let state = states.get(agentId);
        if (!state) {
            state = { extra: new Set() };
            states.set(agentId, state);
        }
        return state;
    };
    // ── 新建 agent 时立刻收窄，别等第一轮把全量 schema 发出去 ──
    ctx.on('agent/created', ({ agent }) => {
        if (!agent)
            return;
        stateOf(agent.id);
        applyTo(agent.id);
    });
    ctx.on('agent/disposed', ({ agent }) => {
        const state = agent && states.get(agent.id);
        state?.dispose?.();
        if (agent)
            states.delete(agent.id);
        // 门禁清理：清队列、清回执、释放定时器，避免泄漏
        if (agent) {
            const gate = gates.get(agent.id);
            if (gate) {
                if (gate.timer)
                    clearTimeout(gate.timer);
                gate.timer = undefined;
                gate.queue.length = 0;
                gate.receipts.length = 0;
                gate.bypassed.length = 0;
                gate.seen.clear();
                gate.current = undefined;
                gates.delete(agent.id);
            }
        }
    });
    // ── 模型侧的开关工具 ──
    ctx.tools.register({
        name: 'tool_toggle',
        description: 'View or change which tools are exposed in THIS session. Hidden tools are removed from the request schema to save context tokens. `action:"list"` shows current visibility and available groups; `action:"on"`/`"off"` takes `names` (exact tool names) or `group` (a bundle such as rea, browser, teams, mcp, subagent, web, media, memory, office).',
        parameters: {
            action: { type: 'string', required: true, enum: ['list', 'on', 'off', 'reset'] },
            names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names to enable or disable.' },
            group: { type: 'string', description: 'Bundle name from config.groups.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                // JSON Schema 的 required 只属于 object（列出必需的属性名）；
                // 挂在 array 属性上会被宿主校验器拒绝：
                // 'schema.properties.visible.required is not supported on type "array"'
                required: ['visible', 'hidden', 'groups'],
                properties: {
                    visible: { type: 'array', items: { type: 'string' } },
                    hidden: { type: 'array', items: { type: 'string' } },
                    groups: { type: 'array', items: { type: 'string' } },
                    gate: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['enabled', 'limit', 'current', 'currentText', 'queued', 'length'],
                        properties: {
                            enabled: { type: 'boolean' },
                            limit: { type: 'number' },
                            current: { type: ['string', 'null'] },
                            currentText: { type: ['string', 'null'] },
                            length: { type: 'number' },
                            queued: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['id', 'from', 'text', 'at'],
                                    properties: {
                                        id: { type: 'string' },
                                        from: { type: 'string' },
                                        text: { type: 'string' },
                                        at: { type: 'number' },
                                    },
                                },
                            },
                            bypassed: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    additionalProperties: false,
                                    required: ['id', 'text', 'at'],
                                    properties: {
                                        id: { type: 'string' },
                                        text: { type: 'string' },
                                        at: { type: 'number' },
                                    },
                                },
                            },
                        },
                    },
                    note: { type: 'string' },
                },
            },
            render: (_args, value) => [
                {
                    type: 'text',
                    text: [
                        `visible (${value.visible.length}): ${value.visible.join(', ') || '(none)'}`,
                        `hidden (${value.hidden.length}): ${value.hidden.join(', ') || '(none)'}`,
                        `groups: ${value.groups.join(', ')}`,
                        value.gate === undefined
                            ? ''
                            : [
                                `群消息门禁: ${value.gate.enabled ? 'on' : 'off'}  上限 ${value.gate.limit}  排队 ${value.gate.length}`,
                                `处理中: ${value.gate.current === null ? '(无)' : `${value.gate.current} ${value.gate.currentText ?? ''}`}`,
                                ...value.gate.queued.map((item, index) => `  ${index + 1}. ${item.from}: ${item.text}`),
                                ...(value.gate.bypassed.length === 0
                                    ? []
                                    : ['旁路（未走门禁，仅观测）:', ...value.gate.bypassed.map((item) => `  - ${item.text || item.id}`)]),
                            ].join('\n'),
                        value.note ?? '',
                    ]
                        .filter(Boolean)
                        .join('\n'),
                },
            ],
        },
        async execute(args, exec) {
            const agentId = exec.agent?.id;
            if (!agentId)
                throw new Error('tool_toggle requires an agent-scoped context');
            const state = stateOf(agentId);
            if (args.action === 'on' || args.action === 'off') {
                const targets = [];
                if (args.names?.length)
                    targets.push(...args.names);
                if (args.group)
                    targets.push(`group:${args.group}`);
                if (targets.length === 0)
                    throw new Error('provide `names` and/or `group`');
                for (const t of targets) {
                    if (args.action === 'on')
                        state.extra.add(t);
                    else
                        state.extra.delete(t);
                }
                applyTo(agentId);
            }
            else if (args.action === 'reset') {
                state.extra.clear();
                applyTo(agentId);
            }
            const agent = ctx.agents?.get?.(agentId);
            const known = agent ? [...ctx.tools.view(agent).knownNames].sort() : [];
            const visible = agent ? [...ctx.tools.view(agent).visible.keys()].filter((n) => n !== 'run_code').sort() : [];
            const hidden = known.filter((n) => !visible.includes(n) && n !== 'run_code');
            const gate = config.gate.showInUi ? statusOf(agentId) : undefined;
            return {
                visible,
                hidden,
                groups: Object.keys(config.groups),
                ...(gate === undefined ? {} : { gate }),
                note: `core=${config.coreTools.length} extra=${state.extra.size}${gate === undefined
                    ? ''
                    : ` · gate=${gate.enabled ? 'on' : 'off'} 处理中=${gate.current ? 1 : 0} 排队=${gate.length}/${gate.limit}`}`,
            };
        },
    });
    ctx.logger?.info?.(`[dsh-tool-toggle] active — core=${config.coreTools.length} groups=${Object.keys(config.groups).length}`);
}
//# sourceMappingURL=index.js.map