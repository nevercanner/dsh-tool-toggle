/**
 * 来源级先验（source prior）—— 巨会话地板的攻城锤。
 *
 * 病灶：巨会话里 MCP 一次性接入几十个工具，其中大量「历史调用率」极低的来源
 * （某 MCP server 从没被真正用过）会占着 schema 涨分母 —— 它们既没被调用、
 * 打分也救不回来（词面/衰减都是零），是死 schema 的结构性来源。
 *
 * 口径：工具名按来源前缀（mcp__<server>__）聚合，跨会话历史调用率预聚合到
 *   ~/.dsh/tool-toggle/priors.json（离线脚本写，运行时只读）。
 * 新接入工具（tools/change 接入、cleanup 首次看见）若来源先验 < 0.05，
 * 直接判 dropped、reason="source-prior"，不进打分分母。
 *
 * fail-open 两条：文件缺失/损坏/超龄 → 整个特性静默关闭，回退旧口径
 * （判定的保守方向是「不误杀」，先验只是加速器）。
 *
 * 纯读 + 纯函数：无 wall clock（now 可注入）、无随机。
 */

import { statSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'

/** 来源前缀 → 调用率（0..1） */
export type SourcePriors = Map<string, number>

export type SourcePriorConfig = {
  /** 总开关（默认关闭） */
  enabled?: boolean
  /** priors.json 路径；相对路径按进程 cwd 解析，~/ 开头按 home 展开 */
  path?: string
  /** 低于该调用率直接判 dropped（默认 0.05） */
  threshold?: number
  /** 文件 mtime 超过该天数视为过期、忽略（默认 30） */
  maxAgeDays?: number
  /** priors.json 路径（任务书配置名；等价 path） */
  priorPath?: string
}

/** 默认阈值：来源调用率 < 5% = 历史几乎不用 */
export const DEFAULT_SOURCE_PRIOR_THRESHOLD = 0.05

/** 默认先验文件：~/.dsh/tool-toggle/priors.json */
export function defaultPriorsPath(): string {
  return join(homedir(), '.dsh', 'tool-toggle', 'priors.json')
}

/**
 * 提取工具名的来源前缀：mcp__<server>__ / acp__<x>__ 这类「来源__命名空间__」形态。
 * 普通工具（read/ops_bash）没有来源层 → undefined（无先验，fail-open 回退打分）。
 */
export function sourcePrefixOf(name: string): string | undefined {
  if (typeof name !== 'string' || name === '') return undefined
  const match = /^((?:[a-z][a-z0-9_]*)__[a-z0-9_-]*__)/.exec(name)
  return match?.[1]
}

/** 某工具的先验调用率；无来源层或先验缺失 → undefined（fail-open） */
export function sourcePriorOf(name: string, priors: SourcePriors | undefined): number | undefined {
  const prefix = sourcePrefixOf(name)
  if (!prefix || !priors) return undefined
  const rate = priors.get(prefix)
  return typeof rate === 'number' && Number.isFinite(rate) ? rate : undefined
}

export type SourcePriorDeps = {
  readFile: (path: string) => string
  statFile: (path: string) => { mtimeMs: number }
  now: () => number
}

function resolvePath(path: string | undefined, priorPath: string | undefined): string {
  // priorPath 为任务书配置名；path 为既有名（向后兼容，两者都给时 priorPath 优先）
  const raw = typeof priorPath === 'string' && priorPath !== ''
    ? priorPath
    : typeof path === 'string' && path !== ''
      ? path
      : defaultPriorsPath()
  if (raw.startsWith('~')) return join(homedir(), raw.slice(2))
  return raw
}

/**
 * 读先验文件（运行时只读）。任何失败 —— 文件缺失、JSON 损坏、全部条目非法、
 * mtime 超龄 —— 返回 undefined，调用方回退旧口径（fail-open）。
 *
 * 文件形状：{ "version": 1, "priors": { "mcp__rea__": 0.02, ... } }（也接受纯 map）。
 * deps 可注入（测试传假 fs + 固定 now），生产走 node:fs 默认。
 */
export function loadSourcePriors(
  config: SourcePriorConfig,
  deps: SourcePriorDeps = { readFile: (p) => readFileSync(p, 'utf8'), statFile: (p) => { const s = statSync(p); return { mtimeMs: s.mtimeMs } }, now: () => Date.now() },
): SourcePriors | undefined {
  if (config?.enabled !== true) return undefined
  const path = resolvePath(config.path, config.priorPath)
  const threshold = Math.max(0, Number(config.threshold ?? DEFAULT_SOURCE_PRIOR_THRESHOLD))
  const maxAgeDays = Math.max(1, Number(config.maxAgeDays ?? 30))
  let raw: unknown
  try {
    raw = JSON.parse(deps.readFile(path))
  } catch {
    return undefined // 文件缺失/损坏：fail-open
  }
  const container = (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { priors?: unknown }).priors)
    ? ((raw as { priors: unknown }).priors as Record<string, unknown>)
    : (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null)
  if (!container) return undefined
  // 超龄检查：文件是离线预聚合的，太旧说明安装形态变了，先验不可信
  try {
    const mtime = deps.statFile(path).mtimeMs
    const ageDays = (deps.now() - mtime) / 86_400_000
    if (!Number.isFinite(ageDays) || ageDays > maxAgeDays) return undefined
  } catch {
    return undefined
  }
  const priors: SourcePriors = new Map()
  for (const [prefix, rate] of Object.entries(container)) {
    if (typeof prefix !== 'string' || prefix === '') continue
    const num = Number(rate)
    if (!Number.isFinite(num) || num < 0 || num > 1) continue
    priors.set(prefix, num)
  }
  if (priors.size === 0) return undefined
  void threshold
  return priors
}
