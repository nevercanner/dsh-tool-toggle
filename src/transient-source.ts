/**
 * 事件来源在线校验（38）：`tools/change` 事件带不带来源前缀目前是假设。
 *
 * 在线校验口径（已确认语义）：某来源前缀的工具批**接入后整体消失**，
 * 消失轮当轮计 1，之后仍不在可见池里的每一轮继续 +1（removed 名单持续
 * 含缺席工具），累计达 threshold（默认 2）→ 该来源判瞬态。下一批同来源
 * 工具接入时直接判 dropped（reason="transient-source"），不等离线先验。
 * 也就是说「消失后累计 2 轮」——不是从首次接入起算，尖峰批当轮消失
 * 下一轮就够格判瞬态，不存在「中间还有一轮工具留在 allow 里」的窗口。
 *
 * 来源前缀提取口径同 sourcePrior（mcp__server__）：先剥 MCP 前缀，再取前两个
 * 段（skill__dev-tools__ / agent_teams__ / pipeline__…）。
 *
 * 纯函数：同样的输入同样的输出；计数器由调用方持有（transientSources），
 * 不引入 wall clock、不引入随机数。
 */

import { sourcePrefixOf } from './source-prior.js'

/** 瞬态来源默认阈值：来源工具整体消失累计 2 轮判瞬态 */
export const TRANSIENT_SOURCE_DEFAULT_THRESHOLD = 2

/**
 * 记录一批被移除的工具名：按来源前缀累计消失计数（同一来源多工具同轮只计一次）。
 * 达到 threshold 的来源进 transient 集合。
 */
export function markSourcesRemoved(removed: string[], transient: Map<string, number>): void {
  const seenThisRound = new Set<string>()
  for (const name of removed) {
    const prefix = sourcePrefixOf(name)
    if (!prefix) continue
    if (seenThisRound.has(prefix)) continue
    seenThisRound.add(prefix)
    transient.set(prefix, (transient.get(prefix) ?? 0) + 1)
  }
}

/**
 * 本轮接入的工具里，命中瞬态来源的判 dropped。
 * 返回 dropped 名单与原因（按名字排序，同来源一条 reason 覆盖该来源全部工具）。
 */
export function transientDrops(
  names: string[],
  transient: Map<string, number>,
  threshold: number,
): { dropped: string[]; reasons: Record<string, string> } {
  const dropped: string[] = []
  const reasons: Record<string, string> = {}
  for (const name of names) {
    const prefix = sourcePrefixOf(name)
    if (!prefix) continue
    if ((transient.get(prefix) ?? 0) < threshold) continue
    dropped.push(name)
    reasons[name] = `transient-source:${prefix}`
  }
  return { dropped, reasons }
}
