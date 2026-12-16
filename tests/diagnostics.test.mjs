#!/usr/bin/env node
/**
 * 阶段一断言：诊断埋点的三条硬要求
 *  1. 关闭时零额外开销（不注册监听、不写文件）
 *  2. 打开后每个 step 一行，字段齐全且口径来自宿主 schemas()
 *  3. fail-open：schemas() 抛错只 warn，不影响本轮
 * 另加：estimateTokens 是纯函数（同输入同输出）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, estimateTokens, TOKEN_ESTIMATOR } from '../lib/index.js'

let pass = 0
let fail = 0
const check = (name, condition, detail = '') => {
  if (condition) {
    pass += 1
    console.log(`PASS  ${name}`)
  } else {
    fail += 1
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function makeHost({ schemasThrows = false } = {}) {
  const handlers = new Map()
  const warnings = []
  // 零开销的量化证据：关闭埋点时这个计数必须停在 0
  const stats = { schemaCalls: 0 }
  const definitions = [
    { name: 'read', description: '读文件', parameters: { type: 'object' } },
    { name: 'ops_bash', description: '跑命令', parameters: { type: 'object' } },
  ]
  const agentCtx = {
    tools: {
      restrict() {
        return () => {}
      },
      visible() {
        return new Map(definitions.map((d) => [d.name, d]))
      },
      names() {
        return { known: new Set(['read', 'ops_bash']), restrictable: new Set(['read', 'ops_bash']) }
      },
      schemas() {
        stats.schemaCalls += 1
        if (schemasThrows) throw new Error('boom')
        return definitions
      },
      register() {
        return () => {}
      },
    },
  }
  const agent = { id: 'diag-session', ctx: agentCtx }
  return {
    warnings,
    stats,
    agent,
    handlers,
    ctx: {
      tools: agentCtx.tools,
      agents: { get: (id) => (id === agent.id ? agent : undefined) },
      logger: { info() {}, warn: (message) => warnings.push(message) },
      on(event, listener) {
        handlers.set(event, [...(handlers.get(event) ?? []), listener])
        return () => {}
      },
      provide() {},
      effect() {},
      get() {
        return undefined
      },
    },
  }
}

const baseConfig = (overrides = {}) => ({
  enabled: true,
  coreTools: ['read', 'ops_bash'],
  groups: {},
  defaultAllow: [],
  defaultDeny: [],
  turnScoped: true,
  diagnostics: { enabled: false, path: 'diagnostics/never.jsonl' },
  // 阶段二起 cleanup 默认开启也会注册 pre-step / 调 schemas()；这套用例只验 diagnostics 本身，
  // 把 cleanup 关掉才能让「关闭时零开销」的断言仍然只指向 diagnostics（断言本身未改）。
  cleanup: { enabled: false },
  gate: { enabled: false, limit: 5, showInUi: false },
  ...overrides,
})

const emit = (host, event, payload) => {
  for (const listener of host.handlers.get(event) ?? []) {
    const result = listener(payload, async () => payload)
    if (result && typeof result.then === 'function') result.catch(() => {})
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-tool-toggle-diag-'))
const jsonl = join(dir, 'tool-usage.jsonl')
const messages = [
  { role: 'user', content: '看一下 read 和 ops_bash 怎么配合' },
  { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: {} }] },
]

try {
  // 1) 关闭：不注册监听、不写文件
  const offHost = makeHost()
  apply(offHost.ctx, baseConfig())
  check('1 关闭时不注册 agent/pre-step 监听', !offHost.handlers.has('agent/pre-step'))
  apply(offHost.ctx, baseConfig())
  emit(offHost, 'agent/pre-step', { agent: offHost.agent, messages, step: 1 })
  check('1 关闭时不写 JSONL', !existsSync(jsonl))
  check('1 关闭时 schemas() 零调用', offHost.stats.schemaCalls === 0, `calls=${offHost.stats.schemaCalls}`)

  // 2) 打开：一行一请求，字段齐全
  const onHost = makeHost()
  apply(onHost.ctx, baseConfig({ diagnostics: { enabled: true, path: jsonl } }))
  check('2 打开时注册 agent/pre-step 监听', onHost.handlers.has('agent/pre-step'))
  emit(onHost, 'agent/pre-step', { agent: onHost.agent, messages, step: 1 })
  const lines = readFileSync(jsonl, 'utf8').trim().split('\n')
  check('2 每步写一行', lines.length === 1, `lines=${lines.length}`)
  const record = JSON.parse(lines[0])
  check('2 记录带 estimator', record.estimator === TOKEN_ESTIMATOR, record.estimator)
  check('2 enabledTools 来自宿主 schemas()', record.enabledTools.length === 2, String(record.enabledTools.length))
  check(
    '2 每项含 estimatedDefinitionTokens',
    record.enabledTools.every((entry) => typeof entry.estimatedDefinitionTokens === 'number'),
  )
  check(
    '2 toolDefinitionTokens = 各项之和',
    record.toolDefinitionTokens ===
      record.enabledTools.reduce((sum, entry) => sum + entry.estimatedDefinitionTokens, 0),
    String(record.toolDefinitionTokens),
  )
  check('2 本轮调用被记录', record.calledThisTurn.includes('read'), JSON.stringify(record.calledThisTurn))
  check('2 累计调用次数为 1', record.callCountTotal === 1, String(record.callCountTotal))
  check('2 只存 query 长度与哈希', record.queryLen > 0 && /^[0-9a-f]{16}$/.test(record.queryHash))
  check('2 不存 query 原文', !JSON.stringify(record).includes('怎么配合'))
  // 39 观测补强：探测命中的事件名写进 JSONL（fake host 认第一个候选名）
  check('2 中断探测位写入 JSONL', record.interruptEventProbed === 'agent/killed', String(record.interruptEventProbed))

  // 真实宿主契约：payload.messages 恒为空，转录在 agent.session.derived
  const derivedHost = makeHost()
  apply(derivedHost.ctx, baseConfig({ diagnostics: { enabled: true, path: jsonl } }))
  derivedHost.agent.session = { derived: messages }
  emit(derivedHost, 'agent/pre-step', { agent: derivedHost.agent, messages: [], step: 9, turn: 7 })
  const derivedRecord = JSON.parse(readFileSync(jsonl, 'utf8').trim().split('\n').pop())
  check('2 payload.messages 为空时改读 session.derived', derivedRecord.calledThisTurn.includes('read'), JSON.stringify(derivedRecord.calledThisTurn))
  check('2 payload.turn 优先于自算轮次', derivedRecord.turn === 7, String(derivedRecord.turn))

  // 同一调用重复出现在多个 step 里不重复计数
  emit(onHost, 'agent/pre-step', { agent: onHost.agent, messages, step: 2 })
  const second = JSON.parse(readFileSync(jsonl, 'utf8').trim().split('\n')[1])
  check('2 重复 step 不重复计数', second.callCountTotal === 1, String(second.callCountTotal))

  // 3) fail-open：schemas() 抛错 → 只 warn
  const throwHost = makeHost({ schemasThrows: true })
  apply(throwHost.ctx, baseConfig({ diagnostics: { enabled: true, path: join(dir, 'boom.jsonl') } }))
  let threw = false
  try {
    emit(throwHost, 'agent/pre-step', { agent: throwHost.agent, messages, step: 1 })
  } catch {
    threw = true
  }
  check('3 schemas 抛错不冒泡', threw === false)
  check('3 抛错时记一条 warn', throwHost.warnings.some((line) => line.includes('诊断埋点失败')))

  // 4) 纯函数
  const a = estimateTokens({ name: 'read', parameters: { type: 'object' } })
  const b = estimateTokens({ name: 'read', parameters: { type: 'object' } })
  check('4 estimateTokens 确定性', a === b && a > 0, `${a} vs ${b}`)
  check('4 estimateTokens(null) = 0', estimateTokens(null) === 0)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail === 0 ? 0 : 1)
