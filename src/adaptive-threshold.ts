/**
 * 自适应 dropThreshold —— **纯函数**，同输入同输出，无 wall clock / 随机。
 *
 * 动机：默认 0.5 在长会话里太松（巨会话结构性死 schema 偏高），在会话前期又偏紧
 * （早期 header 里「还没轮到被调用」的工具占分母，卸太狠反而抖动）。按会话规模分档：
 *   · 短会话（turn < shortSessionTurns 且可见工具数 < giantToolPool）→ 0.5（宽松，保活跃工具）
 *   · 其余（巨会话）→ giantThreshold（默认 0.3，收得更狠）
 *
 * 默认 enabled:false —— 关闭时恒返回配置 dropThreshold，现有矩阵门槛（短 ≤5% / 巨 ≤20%）
 * 一字节都不动。开启后由 runCleanup 传入真实 turn 与可见工具数。
 */

export type AdaptiveThresholdConfig = {
  /** 总开关（默认关闭） */
  enabled?: boolean
  /** 25. 二阶校准：连续 N 轮观测死 schema 占比低于 relaxBelow → 阈值放宽；高于 tightenAbove → 收紧（滞回防振荡） */
  secondOrder?: {
    /** 连续 N 轮达标才动作（默认 3） */
    rounds?: number
    /** 低于该占比 → 阈值放宽（默认 0.05） */
    relaxBelow?: number
    /** 高于该占比 → 阈值收紧（默认 0.2） */
    tightenAbove?: number
    /** 放宽后的阈值（默认 0.6） */
    relaxedThreshold?: number
    /** 收紧后的阈值（默认 0.25） */
    tightenedThreshold?: number
  }
  /** turn < 该值算短会话（默认 30） */
  shortSessionTurns?: number
  /** 可见工具数 < 该值才算「非巨会话」（默认 120） */
  giantToolPool?: number
  /** 巨会话阈值（默认 0.3） */
  giantThreshold?: number
  /** 配置的清理阈值（关闭时的返回值；也作为巨会话的分档基准） */
  dropThreshold: number
}

/** 短会话阈值：任务书固定 0.5（不进配置，避免配置面膨胀） */
export const SHORT_SESSION_THRESHOLD = 0.5

function finite(value: number | undefined, fallback: number): number {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

/**
 * 解析本轮该用的 dropThreshold。
 *
 * @param config cleanup.adaptiveThreshold（缺省字段按默认值）
 * @param turn 本轮轮次（宿主 payload.turn 口径）
 * @param visibleCount 当前可见工具数（known.size 口径）
 */
export function resolveThreshold(
  config: AdaptiveThresholdConfig,
  turn: number,
  visibleCount: number,
  observedDeadRatio?: number,
  recentDeadRatios?: number[],
): number {
  const shortSessionTurns = Math.max(1, finite(config?.shortSessionTurns, 30))
  const giantToolPool = Math.max(1, finite(config?.giantToolPool, 120))
  const giantThreshold = finite(config?.giantThreshold, 0.3)
  if (config?.enabled !== true) return finite(config?.dropThreshold, 0.5)
  const isShortSession = Number(turn) > 0 && Number(turn) < shortSessionTurns && Number(visibleCount) < giantToolPool
  let threshold = isShortSession ? SHORT_SESSION_THRESHOLD : giantThreshold
  // 25. 二阶校准（滞回）：连续 N 轮观测占比达标才动作 —— 防单轮噪声触发振荡
  const second = config?.secondOrder
  if (second && config?.enabled === true && Number.isFinite(Number(observedDeadRatio))) {
    const rounds = Math.max(1, Math.floor(Number(second.rounds ?? 3)))
    const relaxBelow = Number(second.relaxBelow ?? 0.05)
    const tightenAbove = Number(second.tightenAbove ?? 0.2)
    const recent = (Array.isArray(recentDeadRatios) ? recentDeadRatios : []).slice(-rounds)
    if (recent.length >= rounds) {
      const allLow = recent.every((r) => Number.isFinite(r) && r < relaxBelow)
      const allHigh = recent.every((r) => Number.isFinite(r) && r > tightenAbove)
      if (allLow) threshold = Number(second.relaxedThreshold ?? 0.6)
      else if (allHigh) threshold = Number(second.tightenedThreshold ?? 0.25)
    }
  }
  return threshold
}
