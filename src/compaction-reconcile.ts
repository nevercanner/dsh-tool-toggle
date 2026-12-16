/**
 * 与压缩器对账（43）：前缀失效里有多少是本插件导致的、多少是压缩器导致的。
 *
 * 口径：诊断 JSONL 每行已带 compactionThisTurn（宿主压缩事件探测位命中时为 true，
 * 探测不到时恒 false —— 降级路径，全部算「本插件或未知」）。汇总层按行拆分：
 *  - compaction：本轮有压缩事件且签名变化 → 压缩器导致（或至少与压缩同轮）
 *  - plugin：本插件施加导致的签名变化（其余）
 *  - unattributed：数据不足（旧记录无 compactionThisTurn 字段）
 *
 * 纯函数：同样的输入同样的输出。旧记录（schemaVersion<2 无该字段）按
 * unattributed 处理，不冒充任何一方 —— 诚实降级，不猜。
 */

export type CompactionAttribution = {
  /** 压缩器同轮导致的签名变化次数 */
  compaction: number
  /** 本插件施加导致的签名变化次数 */
  plugin: number
  /** 无法归因（旧记录缺字段） */
  unattributed: number
}

export type DiagnosticRecord = {
  compactionThisTurn?: boolean
  /** enabledTools 名排序后 join 的签名（tool-report 汇总层已算好） */
  signature?: string
}

/**
 * 把签名变化序列拆成三类。signatures 是按时间顺序的签名数组（相邻比较）。
 * compactionFlags 与 signatures 等长（每轮一条；undefined = 旧记录）。
 */
export function attributeInvalidations(
  signatures: string[] | undefined,
  compactionFlags: boolean[] | undefined,
): CompactionAttribution {
  const result: CompactionAttribution = { compaction: 0, plugin: 0, unattributed: 0 }
  if (!Array.isArray(signatures) || signatures.length < 2) return result
  const flags = Array.isArray(compactionFlags) ? compactionFlags : undefined
  for (let index = 1; index < signatures.length; index += 1) {
    if (signatures[index] === signatures[index - 1]) continue
    if (flags === undefined) {
      result.unattributed += 1
    } else if (flags[index]) {
      result.compaction += 1
    } else {
      result.plugin += 1
    }
  }
  return result
}
