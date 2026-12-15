#!/usr/bin/env node
/**
 * 阶段一 fixture：20 个工具、5 轮对话、其中 12 个从头到尾没被调用。
 *
 * 作用：造一份可复现的 diagnostics/tool-usage.jsonl，用来跑 `npm run tools:report`，
 * 把「开启但从未调用的死 schema 占多少 token」量出来（这是验收硬指标，总量只是参考列）。
 *
 * 假宿主刻意按宿主真实语义实现：
 *  - `restrict({allow})` 设置该 agent 的过滤集合（宿主里是 layers 的 restriction）
 *  - `view(agent)` / `schemas(agent)` 只返回过滤后仍可见的定义
 * 这样埋点取到的就是「真正进请求的定义」，不是插件猜的集合。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { apply } from '../lib/index.js'
import { PARAMETERS as parameters, TOOLS, TURNS } from './fixtures.mjs'

const OUT = resolve('diagnostics/fixture-tool-usage.jsonl')

/** 20 个工具：描述与 parameters 都是 JSON Schema 风格，长度接近真实 schema */


/** 5 轮对话脚本：每轮先有用户输入，再有 assistant 的 tool-call 块 */

function makeHost({ diagnostics }) {
  const handlers = new Map()
  const tools = TOOLS.map(([name, description]) => ({ name, description, parameters }))
  const agentCtx = {
    tools: {
      restrict(filter) {
        agentCtx.allow = filter?.allow ? new Set(filter.allow) : undefined
        return () => {
          agentCtx.allow = undefined
        }
      },
      visible() {
        const visible = new Map()
        for (const tool of tools) {
          if (agentCtx.allow && !agentCtx.allow.has(tool.name)) continue
          visible.set(tool.name, tool)
        }
        return visible
      },
      names() {
        return { known: new Set(tools.map((tool) => tool.name)), restrictable: new Set(tools.map((tool) => tool.name)) }
      },
      schemas(scope) {
        void scope
        const visible = agentCtx.tools.visible()
        return [...visible.values()].map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        }))
      },
      register() {
        return () => {}
      },
    },
  }
  const agent = { id: 'fixture-session', ctx: agentCtx }
  const ctx = {
    tools: agentCtx.tools,
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    logger: { info: () => {}, warn: (message) => console.log(`[warn] ${message}`) },
    on(event, listener) {
      handlers.set(event, [...(handlers.get(event) ?? []), listener])
      return () => {}
    },
    provide() {},
    effect() {},
    get() {
      return undefined
    },
  }
  return { ctx, agent, handlers, diagnostics }
}

const host = makeHost({ diagnostics: true })
apply(host.ctx, {
  enabled: true,
  coreTools: TOOLS.map(([name]) => name),
  groups: {},
  defaultAllow: [],
  defaultDeny: [],
  turnScoped: true,
  diagnostics: { enabled: true, path: OUT },
  gate: { enabled: false, limit: 5, showInUi: false },
})

const emit = (event, payload) => {
  for (const listener of host.handlers.get(event) ?? []) {
    const result = listener(payload, async () => payload)
    if (result && typeof result.then === 'function') result.catch(() => {})
  }
}

mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, '', 'utf8') // 每次重跑都从干净的 JSONL 开始

emit('agent/created', { agent: host.agent })

const transcript = []
let step = 0
for (const [turnIndex, turn] of TURNS.entries()) {
  transcript.push({ role: 'user', source: { kind: 'user' }, content: turn.query })
  step += 1
  emit('agent/pre-step', { agent: host.agent, messages: transcript, step })

  const blocks = turn.calls.map((name, index) => ({
    type: 'tool-call',
    id: `call-${turnIndex + 1}-${index + 1}`,
    name,
    arguments: { path: 'src/index.ts', query: name },
  }))
  transcript.push({ role: 'assistant', content: blocks })
  transcript.push({
    role: 'tool',
    source: { kind: 'tool', callId: blocks[0].id },
    toolCallId: blocks[0].id,
    content: [{ type: 'text', text: 'ok' }],
  })
  step += 1
  emit('agent/pre-step', { agent: host.agent, messages: transcript, step })
}

console.log(`fixture JSONL 已写入：${OUT}`)
console.log(`工具 ${TOOLS.length} 个 · 轮次 ${TURNS.length} 轮 · 被调用 ${new Set(TURNS.flatMap((t) => t.calls)).size} 个`)
