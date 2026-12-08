// 阶段三：未回调用的驻留期（pendingExpiry）—— 纯函数契约
//
// 为什么单独一个文件：这块逻辑以前长在 `index.ts` 的闭包里（opened 只有 call 进、result 出），
// 一个结果永远不回就把那个工具**永久** pin 住，而且指标上看不出来。抽成 `history.ts`
// 之后，下面这几条断言才能直接对着输入输出写，而不是只能靠装配后的整链去碰。
//
// 编号口径（与 `npm run tools:baseline` 的 `callsSample` 同源，不重编号）：
// `tool/call.turn` 与 `agent/pre-step` 的 `payload.turn` 是同一套宿主编号；fork 会话
// 从父会话的 37 起也照原样用。下面 T3 就直接用 37/38/39 构造「发出轮 / 下一轮 / 过期轮」。
import { collectHistory } from '../lib/history.js'
import { planCleanup } from '../lib/cleanup.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// seq 从 1 起：`usage` 的累加条件是 `seq > cursor`，游标初值 -1（v0.4.1 起；之前是 0，
// 会静默跳过 seq=0 的事件）。真实会话里第一个 tool/call 也不会是 seq 0（前面有
// session/created 等框架事件），所以这条差异在生产上不显形，T10 专门把它钉住。
const call = (seq, callId, name, turn) => ({
  type: 'tool/call',
  seq,
  data: { turn, step: 1, callId, name, arguments: '{}' },
})
const result = (seq, callId, content = 'ok') => ({
  type: 'tool/result',
  seq,
  data: { callId, message: { role: 'tool', content } },
})
const user = (seq, text) => ({
  type: 'user/message',
  seq,
  data: { message: { role: 'user', content: text } },
})

// ── T1. 正常到达：结果回了就出队 ───────────────────────────────────
{
  const usage = new Map()
  const history = collectHistory(
    [user(1, '把 read 的结果总结一下'), call(2, 'c1', 'read', 3), result(3, 'c1')],
    { turn: 3, pendingExpiryTurns: 2, cursor: 0, usage },
  )
  check('T1 同轮回结果的调用出队（pending 里没有 read）',
    !history.pending.includes('read') && history.expired.length === 0,
    JSON.stringify(history.pending))
  check('T1b usage 记一次调用，lastUsedTurn = 调用轮次',
    usage.get('read')?.count === 1 && usage.get('read')?.lastUsedTurn === 3,
    JSON.stringify(usage.get('read')))
  check('T1c chain 记录窗口内的调用（turn - callTurn <= 1）',
    history.chain.includes('read'), JSON.stringify(history.chain))
  check('T1d query 取最后一条 user/message',
    history.query === '把 read 的结果总结一下', history.query)
}

// ── T2. 到达后被上下文折叠重写：同一 callId 多一份更短的 result ──────
// 真实会话 6 对样本就是这个形状：同 turn/step/role/source.kind，只有 content 变短，
// 第二次 seq 在原结果之后几百条（首次 84 / 二次 412）。
{
  const usage = new Map()
  const log = [
    call(1, 'c2', 'pwsh', 5),
    result(2, 'c2', 'very long output …'),
    result(412, 'c2', 'truncated'),
  ]
  const history = collectHistory(log, { turn: 5, pendingExpiryTurns: 2, cursor: 0, usage })
  check('T2 重写的第二份 result 不把工具重新标成 inflight',
    history.pending.length === 0, JSON.stringify(history.pending))
  check('T2b 重写不把 lastUsedTurn 往后推（用 tool/call 轮次，不用 result seq）',
    usage.get('pwsh')?.lastUsedTurn === 5, JSON.stringify(usage.get('pwsh')))
  check('T2c 重写不让调用次数翻倍',
    usage.get('pwsh')?.count === 1, JSON.stringify(usage.get('pwsh')))
  check('T2d 重写不产生过期/孤儿噪音',
    history.expired.length === 0, JSON.stringify(history.expired))

  // 评审点：如果拿「二次 seq」当结果到达时刻，驻留期会被误算成「结果晚到」。
  // 这里把清理轮次推到重写之后很远，仍应看到「已到达」而不是「过期」。
  const late = collectHistory(log, { turn: 400, pendingExpiryTurns: 2, cursor: 0, usage: new Map() })
  check('T2e 重写时刻在很后面，也不延长驻留期（结果在首次 seq 时已算到达）',
    late.pending.length === 0 && late.expired.length === 0,
    JSON.stringify({ pending: late.pending, expired: late.expired }))
}

// ── T3. 发出未回：窗口内受保护，超过窗口就过期（否则永久 pin）──────
// turn 直接用 fork 会话的原始编号（37 起），不重编号。
{
  const log = [call(1, 'c9', 'workflow', 37)]
  const at = (turn, pendingExpiryTurns = 2) => {
    const usage = new Map()
    const history = collectHistory(log, { turn, pendingExpiryTurns, cursor: 0, usage })
    return { history, usage }
  }
  const { history: h37 } = at(37)
  const { history: h38 } = at(38)
  const { history: h39, usage: u39 } = at(39)
  check('T3 发出轮 37：在飞 → pending 含 workflow',
    h37.pending.includes('workflow') && h37.expired.length === 0,
    JSON.stringify(h37))
  check('T3b 下一轮 38：仍在驻留期内（发出轮 + 1）',
    h38.pending.includes('workflow') && h38.expired.length === 0,
    JSON.stringify(h38))
  check('T3c 轮 39：age=2 ≥ 驻留期 2 → 过期出队，带 callId/turn/age',
    h39.pending.length === 0
      && h39.expired.length === 1
      && h39.expired[0].callId === 'c9'
      && h39.expired[0].name === 'workflow'
      && h39.expired[0].turn === 37
      && h39.expired[0].age === 2,
    JSON.stringify(h39.expired))
  check('T3d 过期只撤 inflight 保护，不删调用画像（lookback 窗口内仍高分）',
    u39.get('workflow')?.count === 1 && u39.get('workflow')?.lastUsedTurn === 37,
    JSON.stringify(u39.get('workflow')))
}

// ── T4. 幂等：重复 result / 孤儿 result ─────────────────────────━━
{
  const usage = new Map()
  const history = collectHistory(
    [call(1, 'c4', 'ops_grep', 2), result(2, 'c4'), result(3, 'c4'), result(900, 'c4')],
    { turn: 6, pendingExpiryTurns: 2, cursor: 0, usage },
  )
  check('T4 多份 result 只算一次调用，且不因重复而变成过期',
    usage.get('ops_grep')?.count === 1 && history.expired.length === 0,
    JSON.stringify({ usage: usage.get('ops_grep'), expired: history.expired }))

  const history2 = collectHistory(
    [call(1, 'c5', 'read', 2), result(2, 'ghost')],
    { turn: 2, pendingExpiryTurns: 2, cursor: 0, usage: new Map() },
  )
  check('T4b 孤儿 result（对应 call 不存在）被默默忽略，read 仍在飞',
    history2.pending.includes('read') && history2.expired.length === 0,
    JSON.stringify(history2.pending))
}

// ── T5. 轮次不可知：宁可多留，也不误杀在飞调用 ────────────────────
{
  const usage = new Map()
  const history = collectHistory(
    [call(10, 'c6', 'workflow', 0)],
    { turn: 99, pendingExpiryTurns: 2, cursor: 0, usage },
  )
  check('T5 tool/call 没有 turn 时不判过期（保守保留）',
    history.pending.includes('workflow') && history.expired.length === 0,
    JSON.stringify(history))
  check('T5b 缺 turn 不写 lastUsedTurn（不污染时间衰减）',
    usage.get('workflow')?.count === 1 && usage.get('workflow')?.lastUsedTurn === undefined,
    JSON.stringify(usage.get('workflow')))
}

// ── T6. pendingExpiryTurns=0：旧行为（永不回收，调试用）──────────
{
  const history = collectHistory(
    [call(1, 'c7', 'workflow', 1)],
    { turn: 99, pendingExpiryTurns: 0, cursor: 0, usage: new Map() },
  )
  check('T6 pendingExpiryTurns=0 → 永不回收',
    history.pending.includes('workflow') && history.expired.length === 0,
    JSON.stringify(history))
}

// ── T7. 接上打分：驻留期内保住，过期后交回打分判定 ────────────────
// 这一条是整件事的目的：pending 的意义就是让 `planCleanup` 的 inflight 保护生效。
{
  const log = [call(1, 'c8', 'workflow', 1)]
  const usage = { workflow: { count: 1, lastUsedTurn: 1 } }
  const base = {
    turn: 6,
    query: '帮我看看天气',
    lookbackTurns: 5,
    dropThreshold: 0.3,
    candidates: [{ name: 'workflow', description: 'run a large multi agent orchestration script' }],
    core: ['read', 'edit'],
    protectCore: false,
    coreGrace: 0.5,
    pinned: [],
    explicit: [],
    chain: [],
  }
  const inflight = collectHistory(log, { turn: 2, pendingExpiryTurns: 2, cursor: 0, usage: new Map() })
  const expired = collectHistory(log, { turn: 6, pendingExpiryTurns: 2, cursor: 0, usage: new Map() })
  const kept = planCleanup({ ...base, usage, pending: inflight.pending, chain: inflight.chain })
  const dropped = planCleanup({ ...base, usage, pending: expired.pending, chain: expired.chain })
  check('T7 驻留期内：inflight 保护生效，workflow 不被清',
    kept.drop.length === 0
      && kept.decisions.some((decision) => decision.name === 'workflow' && decision.reason === 'inflight'),
    JSON.stringify(kept.decisions))
  check('T7b 过期后：同一份 usage 下按分数被清（保护真的撤销了）',
    dropped.drop.includes('workflow'),
    JSON.stringify(dropped.decisions))
}

// F2 的轮次表（与 tests/cleanup.test.mjs 的 fixture 同源）：callTurn 1..5，turn 6 清理。
// 每个 call 都配一份 result —— F2 的 fixture 也是全部回完才清理，pending 为空，
// 这样“留下”只能来自 chain / 分数，不会靠 inflight 绕过验证。
const FX = await import('./fixtures.mjs')
const F2_TOOLS = FX.TOOLS ?? FX.FIXTURE_TOOLS ?? []
const F2_CORE = ['read', 'edit', 'todo_write', 'skill']
const F2_TURNS = { read: 1, ops_grep: 2, ops_bash: 3, edit: 4, web_search: 5, present: 5, todo_write: 5, skill: 5 }

function f2Events(startSeq = 100) {
  const events = []
  let seq = startSeq
  for (const [name, turn] of Object.entries(F2_TURNS)) events.push(call(seq++, 'f' + name, name, turn))
  for (const name of Object.keys(F2_TURNS)) events.push(result(seq++, 'f' + name))
  return events
}

// 集合相等的判据：按 name 的集合比 —— 顺序无关、天然去重、不靠分隔符拼串。
// 不用 join 拼串那种写法：它把「工具名里不含分隔符」这个隐性前提写进了契约，
// 而且必须先排序才能比，排序稍不留神就就地改了被测数组。
function sameSet(a, b) {
  const left = new Set(a)
  const right = new Set(b)
  if (left.size !== right.size) return false
  for (const item of left) if (!right.has(item)) return false
  return true
}

const showSet = (list) => [...new Set(list)].sort().join(',')

// ── T8. chain 收窄到「上一轮」：用 F2 的轮次实跑，与推算表并排核对 ──────
// 喂同一组轮次给 collectHistory + planCleanup，把 score / 阈值 / chain 三项打出来，
// 保证 F2b 变绿是 chain 收窄生效，而不是别的参数在兜。
{
  const events = f2Events()
  const usage = new Map()
  const history = collectHistory(events, { turn: 6, pendingExpiryTurns: 2, cursor: 0, usage })
  const plan = planCleanup({
    turn: 6,
    query: '',
    lookbackTurns: 5,
    dropThreshold: 0.3,
    candidates: F2_TOOLS.map(([name, description]) => ({ name, description })),
    usage: Object.fromEntries(usage),
    core: F2_CORE,
    protectCore: false,
    coreGrace: 0.5,
    pinned: [],
    explicit: [],
    pending: history.pending,
    chain: history.chain,
  })
  const decision = (name) => plan.decisions.find((entry) => entry.name === name)
  const readDecision = decision('read')
  const todoDecision = decision('todo_write')
  const hasThreshold = typeof readDecision?.threshold === 'number'
  check('T8 read（callTurn=1）已出链、按 stale 被清',
    !history.chain.includes('read') && readDecision?.action === 'drop' && readDecision?.reason === 'stale',
    `chain=[${history.chain.join(',')}] read=${JSON.stringify(readDecision)}`)
  check('T8b 实跑分数与推算一致：read 0.0833（阈值 0.15）',
    Math.abs((readDecision?.score ?? -1) - 1 / 12) < 1e-9
      && (!hasThreshold || Math.abs(readDecision.threshold - 0.15) < 1e-9),
    `score=${readDecision?.score} threshold=${hasThreshold ? readDecision.threshold : 'n/a（推算 0.15）'}`)
  check('T8c 上一轮的 core（callTurn=5）仍在链里，按 chain 保留（分数 0.4167 不参与裁定）',
    history.chain.includes('todo_write') && todoDecision?.action === 'keep' && todoDecision?.reason === 'chain',
    `chain=[${history.chain.join(',')}] todo_write=${JSON.stringify(todoDecision)}`)
}

// ── T9. chain 在默认参数下与分数冗余：allow 集合相同，只差 reason 标签 ──
// recency = 1 − age/(lookbackTurns + 1)、score = 0.5 × recency：默认 lookbackTurns 5 下
// age 0/1 的分数是 0.5 / 0.4167，本来就过阈值（非 core 0.3、core 0.15），而 chain 只覆盖
// age 0/1 —— 所以 chainTurns 0 与默认 1 放行同一批工具。这条把「默认下冗余」钉成契约：
// 将来谁调阈值或窗口，这条会红，提醒 chain 开始真正起作用了。
{
  const runPlan = (chainTurns) => {
    const usage = new Map()
    const history = collectHistory(f2Events(), {
      turn: 6,
      pendingExpiryTurns: 2,
      cursor: 0,
      usage,
      chainTurns,
    })
    const plan = planCleanup({
      turn: 6,
      query: '',
      lookbackTurns: 5,
      dropThreshold: 0.3,
      candidates: F2_TOOLS.map(([name, description]) => ({ name, description })),
      usage: Object.fromEntries(usage),
      core: F2_CORE,
      protectCore: false,
      coreGrace: 0.5,
      pinned: [],
      explicit: [],
      pending: history.pending,
      chain: history.chain,
    })
    const keep = plan.decisions.filter((entry) => entry.action === 'keep').map((entry) => entry.name)
    const drop = plan.decisions.filter((entry) => entry.action === 'drop').map((entry) => entry.name)
    const reasons = Object.fromEntries(plan.decisions.map((entry) => [entry.name, entry.reason]))
    return { chain: history.chain, keep, drop, reasons }
  }
  const withChain = runPlan(undefined)
  const noChain = runPlan(0)
  check('T9 chainTurns 0 与默认 1：keep 集合相同（默认参数下 chain 与分数冗余）',
    sameSet(withChain.keep, noChain.keep),
    `keep(默认)=[${showSet(withChain.keep)}] keep(chainTurns=0)=[${showSet(noChain.keep)}]`)
  check('T9b 同一条件下 drop 集合相同：冗余的是判定路径，不是结论',
    sameSet(withChain.drop, noChain.drop),
    `drop(默认)=[${showSet(withChain.drop)}] drop(chainTurns=0)=[${showSet(noChain.drop)}]`)
  check('T9c 只差 reason 标签：todo_write 从 chain 变成 core-grace',
    withChain.reasons.todo_write === 'chain' && noChain.reasons.todo_write === 'core-grace',
    `reason(默认)=${withChain.reasons.todo_write} reason(chainTurns=0)=${noChain.reasons.todo_write}`)
}

// ── T10. 游标起点：seq=0 的事件必须被消费（初值 -1，不是 0）──────────
//
// 病灶：游标初值 0 + 判定 `seq > cursor`，意味着宿主若从 0 开始编号，第一条
// `tool/call` 永远不进 usage、也永远不进 expiry 队列 —— 静默丢一次调用，指标上看不出来。
// 宿主当前从 1 起，生产没踩到；这里把「从 0 起也兼容」写成断言。
{
  const events = [call(0, 'z0', 'read', 1), result(1, 'z0')]
  const usage = new Map()
  const first = collectHistory(events, { turn: 2, pendingExpiryTurns: 2, cursor: -1, usage })
  check('T10a seq=0 的 call 被计入 usage（游标初值 -1）', usage.get('read')?.count === 1, `count=${usage.get('read')?.count}`)
  check('T10b seq=0 的 call 有结果 → 不进 pending', first.pending.length === 0, `pending=${first.pending.join(',')}`)
  check('T10c 游标推进到最大 seq', first.cursor === 1, `cursor=${first.cursor}`)
  const again = collectHistory(events, { turn: 3, pendingExpiryTurns: 2, cursor: first.cursor, usage })
  check('T10d 用返回游标重扫不重复计数', usage.get('read')?.count === 1, `count=${usage.get('read')?.count}`)
}

// ── 汇总 ──────────────────────────────────────────────────────────
const failed = results.filter((entry) => !entry.ok)
for (const entry of results) console.log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}${entry.extra ? ` — ${entry.extra}` : ''}`)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
