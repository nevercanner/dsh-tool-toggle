

// schema token 增量缓存（schema-cache.ts）验收测试
//
// C1 同 allow 二次 compile 命中；C2 allow 变更未命中；C3 LRU 淘汰；C4 schemaHash 变化触发重算。
// 装配级证据走 diagnostics JSONL 的 schemaCacheHit 字段（唯一对外可见面）。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { createSchemaCache, stableSchemaHash, estimateToolTokens, projectToolSchema } from '../lib/schema-cache.js'
import { TOKEN_ESTIMATOR } from '../lib/tokenize.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

const CORE = ['read', 'edit']
const CATALOG = [
  { name: 'read', description: 'read a file from disk', parameters: { type: 'object' } },
  { name: 'edit', description: 'edit a file by literal replacement', parameters: { type: 'object' } },
  { name: 'pwsh', description: 'run a powershell command', parameters: { type: 'object' } },
]

function makeHost(options = {}) {
  const handlers = new Map()
  const allows = new Map()
  const agents = new Map()
  const makeAgent = (id) => ({
    id,
    session: { log: options.log ?? [] },
    ctx: {
      tools: {
        restrict: (filter) => { allows.set(id, [...(filter.allow ?? [])]); return () => {} },
        schemas: () => {
          if (options.schemasThrows) throw new Error('boom-schemas')
          return options.schemas ?? CATALOG
        },
        names: () => ({ known: new Set((options.schemas ?? CATALOG).map((t) => t.name)), restrictable: new Set([...CORE, ...(options.schemas ?? CATALOG).map((t) => t.name)]) }),
        visible: () => new Map(),
      },
    },
  })
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: {
      restrict: () => () => {},
      names: () => ({ known: new Set(CATALOG.map((t) => t.name)), restrictable: new Set([...CORE, ...CATALOG.map((t) => t.name)]) }),
      visible: () => new Map(),
      schemas: () => CATALOG,
      register: (def) => { ctx.__tool = def; return () => {} },
    },
    agents: { get: (id) => agents.get(id) },
    on: (event, listener) => { const list = handlers.get(event) ?? []; list.push(listener); handlers.set(event, list); return () => {} },
    provide: () => () => {}, get: () => undefined, effect: (fn) => fn(),
  }
  const config = {
    enabled: true,
    coreTools: CORE,
    groups: {},
    defaultAllow: [],
    defaultDeny: [],
    turnScoped: true,
    diagnostics: { enabled: true, path: options.diagPath ?? '/tmp/unused.jsonl' },
    gate: { enabled: false, limit: 5, showInUi: false },
    cleanup: { enabled: false },
  }
  apply(ctx, config)
  const emit = async (event, payload) => {
    const list = handlers.get(event) ?? []
    let index = 0
    const next = async () => { if (index >= list.length) return { kind: 'enter', messages: [] }; const listener = list[index]; index += 1; return listener(payload, next) }
    return next()
  }
  const ensureAgent = (id) => { if (!agents.has(id)) agents.set(id, makeAgent(id)); return agents.get(id) }
  return { ctx, handlers, allows, ensureAgent, emit }
}

// ── C3. LRU 淘汰（容量 64）───────────────────────────────────────────
{
  const cache = createSchemaCache(3)
  cache.set('a', { tokenEstimate: { x: 1 }, schemaHash: 'h1' })
  cache.set('b', { tokenEstimate: { x: 2 }, schemaHash: 'h2' })
  cache.set('c', { tokenEstimate: { x: 3 }, schemaHash: 'h3' })
  check('C3a 容量内全在', cache.size === 3 && cache.get('a')?.tokenEstimate.x === 1)
  cache.set('d', { tokenEstimate: { x: 4 }, schemaHash: 'h4' })
  check('C3b 超容量淘汰最旧（C3a 的 get 刷新过 a → 淘汰 b）', cache.size === 3 && cache.get('b') === undefined && cache.get('a')?.tokenEstimate.x === 1 && cache.get('d')?.tokenEstimate.x === 4,
    `size=${cache.size} a=${cache.get('a') === undefined ? '淘汰' : '在'}`)
  // LRU 语义：get 过的键不淘汰
  const cache2 = createSchemaCache(2)
  cache2.set('a', { tokenEstimate: {}, schemaHash: 'h1' })
  cache2.set('b', { tokenEstimate: {}, schemaHash: 'h2' })
  cache2.get('a') // a 移到尾部
  cache2.set('c', { tokenEstimate: {}, schemaHash: 'h3' })
  check('C3c get 刷新位置（a 存活、b 淘汰）', cache2.get('a') !== undefined && cache2.get('b') === undefined && cache2.size === 2)
  const big = createSchemaCache()
  check('C3d 默认容量 64', big.capacity === 64)
  for (let i = 0; i < 64; i += 1) big.set('k' + i, { tokenEstimate: {}, schemaHash: 'h' })
  check('C3e 64 条全在', big.size === 64)
  big.set('k64', { tokenEstimate: {}, schemaHash: 'h' })
  check('C3f 第 65 条淘汰 k0', big.size === 64 && big.get('k0') === undefined && big.get('k64') !== undefined)
}

// ── 纯函数：稳定哈希与估算口径 ──────────────────────────────────────
{
  const defs = [
    { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'edit', description: '编辑文件', parameters: { type: 'object' } },
  ]
  const hash1 = stableSchemaHash(defs)
  const hash2 = stableSchemaHash([...defs])
  check('C4a 同定义同哈希', hash1 === hash2 && /^[0-9a-f]{16}$/.test(hash1), hash1)
  const swapped = [{ name: 'edit', description: '编辑文件', parameters: { type: 'object' } }, { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } } ]
  check('C4b 数组顺序无关（排序后哈希）', stableSchemaHash(swapped) === hash1)
  const changed = defs.map((d) => ({ ...d, description: d.description + '！' }))
  check('C4c 内容变化 → 哈希变化', stableSchemaHash(changed) !== hash1)
  // get 的哈希闸：同 key 不同 hash → miss（触发重算）
  const cache = createSchemaCache()
  cache.set('k', { tokenEstimate: { read: 10 }, schemaHash: hash1 })
  check('C4d 哈希一致 → 命中', cache.get('k', hash1)?.tokenEstimate.read === 10)
  check('C4e 哈希变化 → 视为 miss（调用方重算）', cache.get('k', stableSchemaHash(changed)) === undefined)
  const est = estimateToolTokens(defs)
  check(
    'C4f 估算口径与 diagnostics 一致（键=工具名、值为正整数）',
    est.read > 0 && est.edit > 0 && Object.keys(est).length === 2, JSON.stringify(est))
  const projected = projectToolSchema(defs[0])
  check('C4g 投影键排序稳定', JSON.stringify(Object.keys(projected)) === '["description","name","parameters"]', JSON.stringify(Object.keys(projected)))
}

// ── C1/C2/C4-装配：JSONL 的 schemaCacheHit 反映缓存命中 ─────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-cache-'))
  const diagPath = join(dir, 'tool-usage.jsonl')
  const host = makeHost({ diagPath })
  const agent = host.ensureAgent('c1')
  await host.emit('agent/created', { agent })
  const readLines = () => readFileSync(diagPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

  // 第 1 步：首次编译（allow = core）→ miss
  await host.emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] })
  const first = readLines()
  check('C2 首次 allow → 未命中（schemaCacheHit=false）', first.length === 1 && first[0].schemaCacheHit === false, JSON.stringify(first[0]))

  // allow 变更（显式 on pwsh）→ 新签名 → miss
  await host.ctx.__tool.execute({ action: 'on', names: ['pwsh'] }, { agent })
  await host.emit('agent/pre-step', { agent, turn: 2, step: 1, messages: [] })
  const second = readLines()
  check('C2b allow 变更（on pwsh）→ 新签名未命中', second.length === 2 && second[1].schemaCacheHit === false, JSON.stringify(second[1]))

  // 回到原 allow（off pwsh）→ 原签名 → 命中
  await host.ctx.__tool.execute({ action: 'off', names: ['pwsh'] }, { agent })
  await host.emit('agent/pre-step', { agent, turn: 3, step: 1, messages: [] })
  const third = readLines()
  check('C1 同 allow 二次编译 → 命中（schemaCacheHit=true）', third.length === 3 && third[2].schemaCacheHit === true, JSON.stringify(third[2]))

  // schema 内容变化（描述改了）→ 哈希变化 → 重算（未命中）。
  // reset 清掉上一轮的 turnDenied（off 过的工具本轮不能再 on），然后 on pwsh：
  // key 与 t2 相同（都含 pwsh），只有哈希变了 —— 哈希闸的直接证据。
  agent.ctx.tools.schemas = () => [
    { name: 'read', description: 'read a file (changed)', parameters: { type: 'object' } },
    { name: 'edit', description: 'edit a file', parameters: { type: 'object' } },
    { name: 'pwsh', description: 'powershell', parameters: { type: 'object' } },
  ]
  await host.ctx.__tool.execute({ action: 'reset' }, { agent })
  await host.ctx.__tool.execute({ action: 'on', names: ['pwsh'] }, { agent })
  await host.emit('agent/pre-step', { agent, turn: 4, step: 1, messages: [] })
  const fourth = readLines()
  check('C4h schema 内容变化 → 哈希闸 miss → 重算（schemaCacheHit=false）', fourth.length === 4 && fourth[3].schemaCacheHit === false, JSON.stringify(fourth[3]))

  // schema 不变再来一次同 key → 新哈希已入库 → 命中
  await host.ctx.__tool.execute({ action: 'reset' }, { agent })
  await host.ctx.__tool.execute({ action: 'on', names: ['pwsh'] }, { agent })
  await host.emit('agent/pre-step', { agent, turn: 5, step: 1, messages: [] })
  const fifth = readLines()
  check('C4i 同 key 同哈希二次编译 → 命中', fifth.length === 5 && fifth[4].schemaCacheHit === true, JSON.stringify(fifth[4]))

  // 现有字段不被破坏
  const record = fifth[4]
  check(
    'C1b 现有 JSONL 字段齐全（estimator/turn/enabledTools…）',
    record.estimator === TOKEN_ESTIMATOR && record.turn === 5 && Array.isArray(record.enabledTools) && typeof record.toolDefinitionTokens === 'number',
    JSON.stringify(Object.keys(record)))

  rmSync(dir, { recursive: true, force: true })
}

// ── 汇总 ────────────────────────────────────────────────────────────
for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1