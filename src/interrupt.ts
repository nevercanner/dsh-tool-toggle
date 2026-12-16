/**
 * 会话中断信号（39）：inflight 队列的生命周期是「pending → result 到达即 dequeue」。
 *
 * 断连 / 截断 / 被 kill 的会话永远不会发 result —— inflight 条目会驻留到会话
 * 结束。驻留期内 `inflight` 理由会把对应工具钉在 allow 里（这是安全设计），
 * 但队列条目本身应当被清掉：会话都断了，pending 语义已无意义。
 *
 * 宿主若暴露会话中断事件（kill/abort/close），监听方调用 clearInflightOnInterrupt：
 * 清空 expiry.pending 与 expiryDenied 两个队列（applyTo 由调用方随后重跑，
 * 本函数不动 applied —— allow 集合保持最后一次成功施加的状态，fail-open）。
 *
 * 降级路径：宿主未提供中断信号时，队列条目继续驻留，驻留期内 inflight 理由
 * 钉住工具 —— 这是当前行为，本插件不改变它。
 */

/**
 * 清空中断会话的 inflight 队列。返回清掉的条目数（诊断用）。
 * 纯函数：不改入参，清空动作由调用方执行（pending/denied 两个容器）。
 */
export function clearInflightOnInterrupt(input: {
  pending: Map<string, unknown>
  denied: Set<string>
}): number {
  return input.pending.size + input.denied.size
}
