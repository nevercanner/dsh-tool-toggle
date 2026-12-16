/**
 * 缓存命中率分叉（33）：「稳定 > 裁剪」这条原则的前提是前缀缓存命中率高。
 *
 * 一次性长会话、每轮 query 差异大的场景里，缓存命中本来就低 —— 这时「为省几十
 * token 不敢动 allow」的代价被高估，允许更激进的 turn-scoped 裁剪。
 *
 * 纯函数约束：命中率从 allow 签名序列算（applyTo 本来就维护的签名历史），
 * 不给 wall clock、不给随机数；同样输入同样输出。
 *
 * 命中率口径：最近 windowTurns 条签名里，相邻两条不变的占比。
 * 签名没变 = 前缀缓存可续 = 命中；签名变了 = 失效。
 * 数据不足（< 2 条）返回 undefined —— 调用方按 fail-open 走稳定模式。
 */

export type CacheAwareConfig = {
  enabled?: boolean
  /** 命中率低于该值才切激进模式（默认 0.5） */
  minHitRate?: number
  /** 统计窗口（条签名，默认 10） */
  windowTurns?: number
  /** 激进模式的 dropThreshold（默认 0.35，比默认 0.5 更狠） */
  aggressiveThreshold?: number
}

/**
 * 算命中率：signatures 是按时间顺序的 allow 签名序列（最新在尾部）。
 * 返回 undefined 表示数据不足（< 2 条），调用方 fail-open 走稳定模式。
 */
export function computeCacheHitRate(signatures: string[] | undefined, window: number): number | undefined {
  if (!Array.isArray(signatures)) return undefined
  const tail = signatures.slice(-Math.max(1, Number(window) || 1))
  if (tail.length < 2) return undefined
  let hits = 0
  for (let index = 1; index < tail.length; index += 1) {
    if (tail[index] === tail[index - 1]) hits += 1
  }
  return hits / (tail.length - 1)
}

export type TrimMode = {
  /** aggressive = 命中率过低，允许更激进的裁剪；stable = 维持保守 */
  mode: 'aggressive' | 'stable'
  /** 本轮生效阈值：stable = 传入的 currentThreshold 原样；aggressive = aggressiveThreshold */
  dropThreshold: number
  /** 参与判定的命中率；undefined = 数据不足，按稳定模式处理 */
  hitRate: number | undefined
  /**
   * 判定原因（纯观测，让面板区分「没触发」和「触发了但没省」）：
   * - stable：开关关闭，或命中率不低于 minHitRate —— 维持保守是主动选择
   * - insufficient-data：开关开着但签名不足 2 条 —— fail-open 走稳定
   * - below-threshold：命中率低于 minHitRate —— 切激进模式
   */
  reason: 'stable' | 'insufficient-data' | 'below-threshold'
}

/**
 * 解析本轮裁剪模式：enabled=false 恒返回稳定模式（阈值原样），
 * 现有矩阵门槛不受影响。hitRate === undefined（数据不足）同样走稳定模式。
 */
export function resolveTrimMode(
  config: CacheAwareConfig,
  hitRate: number | undefined,
  currentThreshold: number,
): TrimMode {
  if (config?.enabled !== true) {
    return { mode: 'stable', dropThreshold: currentThreshold, hitRate, reason: 'stable' }
  }
  if (hitRate === undefined) {
    return { mode: 'stable', dropThreshold: currentThreshold, hitRate, reason: 'insufficient-data' }
  }
  if (hitRate >= Math.max(0, Number(config.minHitRate ?? 0.5) || 0)) {
    return { mode: 'stable', dropThreshold: currentThreshold, hitRate, reason: 'stable' }
  }
  return {
    mode: 'aggressive',
    dropThreshold: Math.min(1, Math.max(0, Number(config.aggressiveThreshold ?? 0.35) || 0)),
    hitRate,
    reason: 'below-threshold',
  }
}
