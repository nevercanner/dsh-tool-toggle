/**
 * 口径漂移检测（48）契约：tests/doc-check.test.mjs
 *
 * 正例：仓库现状 README 与代码常量一致 → exit 0。
 * 反例：README 缺默认值 → exit 1（漂移被抓住）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, cpSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

const run = (root) =>
  execFileSync('node', [join(repoRoot, 'scripts/doc-check.mjs'), root], { encoding: 'utf8' })

test('正例：仓库现状 README 与代码常量一致 → exit 0', () => {
  const out = run(repoRoot)
  assert.match(out, /一致/)
})

test('反例：README 缺配置默认值 → exit 1 并指出漂移', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doc-check-'))
  try {
    cpSync(join(repoRoot, 'src'), join(dir, 'src'), { recursive: true })
    cpSync(join(repoRoot, 'scripts'), join(dir, 'scripts'), { recursive: true })
    // README 缺 aggressiveThreshold 的默认值 0.35（其余保留）
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8')
    writeFileSync(join(dir, 'README.md'), readme.replace(/0\.35/g, '0.30'))
    assert.throws(() => run(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：README 完全缺失配置键 → exit 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doc-check-'))
  try {
    cpSync(join(repoRoot, 'src'), join(dir, 'src'), { recursive: true })
    cpSync(join(repoRoot, 'scripts'), join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), '# 空 README\n')
    assert.throws(() => run(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
