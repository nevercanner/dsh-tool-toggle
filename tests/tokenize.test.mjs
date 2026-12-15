
// tokenize 分脚本估算（CJK 1.5/字 + ASCII 0.25/字）验收测试
//
// T1 纯英文与旧口径一致（0.25/字 = chars/4）；T2 纯中文偏差方向正确（旧口径低估）；
// T3 混排加权；T4 确定性 + 边界。旧口径测试（cleanup/diagnostics 等）不改动，
// 它们 import 的是同一个函数，口径变化对「同口径比较」无影响。
import { estimateTokens, TOKEN_ESTIMATOR } from '../lib/tokenize.js'

const results = []
const check = (name, ok, extra = '') => results.push({ name, ok, extra })

// ── T1. 纯英文：与旧 chars/4 口径完全一致 ──────────────────────────────
{
  const oldWay = (text) => Math.ceil(text.length / 4)
  const samples = ['read a file from disk', 'aaaa', 'tool_call', '{"type":"object"}']
  check('T1 纯英文与旧口径一致（0.25/字 = chars/4）',
    samples.every((s) => estimateTokens(s) === oldWay(s)),
    samples.map((s) => `${s} → ${estimateTokens(s)} vs ${oldWay(s)}`).join(' | '))
  check('T1b 英文 JSON.stringify 路径同口径', estimateTokens({ name: 'read', parameters: { type: 'object' } }) === oldWay(JSON.stringify({ name: 'read', parameters: { type: 'object' } })))
}

// ── T2. 纯中文：偏差方向正确（旧口径 0.25/字 → 新 1.5/字，不再低估）─────
{
  const zh = '读文件并编辑内容'
  check('T2 纯中文高于旧口径（方向正确：旧低估）', estimateTokens(zh) > Math.ceil(zh.length / 4),
    `${zh} → 新 ${estimateTokens(zh)} / 旧 ${Math.ceil(zh.length / 4)}`)
  check('T2b 中文按 1.5 token/字', estimateTokens('中') === 2 && estimateTokens('中文') === 3, `中→${estimateTokens('中')} 中文→${estimateTokens('中文')}`)
  check('T2c 中文描述整体放大（真实会话中文-heavy schema）', estimateTokens('打开浏览器并截图保存') > estimateTokens('open browser and screenshot'), '中文描述不再系统性偏低')
}

// ── T3. 混排加权 ──────────────────────────────────────────────────────
{
  // 'ab中文' = 2×0.25 + 2×1.5 = 3.5 → ceil 4
  check('T3 混排按两类各自计数加权', estimateTokens('ab中文') === 4, `'ab中文' → ${estimateTokens('ab中文')}（期望 4）`)
  check('T3b 混排 JSON 对象同样加权', estimateTokens({ name: '读文件', description: 'read it' }) === estimateTokens('{"name":"读文件","description":"read it"}'), '')
  check('T3c 全半角/emoji 等非 ASCII 非 CJK 按 0.25 计', estimateTokens('a—b') === 1, `'a—b' → ${estimateTokens('a—b')}（— 按其他计）`)
}

// ── T4. 确定性 + 边界 ─────────────────────────────────────────────────
{
  const values = [
    '中文 mixed 文本 123',
    { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ['a', '中文', 'b'],
    null,
    undefined,
    42,
    '',
    '😀 emoji 与 中文',
  ]
  check('T4 纯函数确定性：同输入两次结果一致',
    values.every((v) => estimateTokens(v) === estimateTokens(v)))
  check('T4b null/undefined = 0', estimateTokens(null) === 0 && estimateTokens(undefined) === 0)
  check('T4c 空串 = 0', estimateTokens('') === 0)
  check('T4d 数字等非字符串走 String() 兜底', Number.isFinite(estimateTokens(42)))
  check('T4e 估算器标识已更新（报告据此拒绝混口径）', TOKEN_ESTIMATOR === 'cjk1.5+ascii0.25@1', TOKEN_ESTIMATOR)
  // ── T5. 空串 / 纯空白 → 0 ─────────────────────────────────────────
  check('T5 空串 = 0', estimateTokens('') === 0)
  check('T5b 纯空白 = 0（零信息零 token）', estimateTokens('   ') === 0 && estimateTokens('\t\n') === 0, String(estimateTokens('   ')))
  check('T5c 空白字符串在 JSON 里仍按外层非空白计（序列化本身有字符）', estimateTokens({ description: '   ' }) > 0)

  // CJK 扩展区字符也按 CJK 计
  check('T4f CJK 扩展 A 区按 1.5/字', estimateTokens('㐀㐁') === 3, `㐀㐁 → ${estimateTokens('㐀㐁')}`)
}

for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.extra ? ' — ' + r.extra : ''))
const failed = results.filter((r) => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过')
if (failed.length > 0) process.exitCode = 1
