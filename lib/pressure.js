/**
 * 上下文压力提示。
 *
 * 工具执行时只能拿到 `exec.agent`（仅一个 id），拿不到 session；而
 * `tokenMeter.contextPressure` 需要 session。所以监听 `session/event`
 * 建立 id → session 映射，工具按 agent id 反查。
 *
 * 提示频率受控：同一档位只提示一次，压缩次数变化后才重新提示，
 * 否则每次工具调用都会重复，变成噪音。
 *
 * @module dsh-file-outline/lib/pressure
 */

/** 到达该比例时提示可以考虑换对话。 */
const WARN_RATIO = 0.7

/** 到达该比例时警告已过压缩阈值。 */
const URGENT_RATIO = 0.8

/**
 * 建立并维护 session 映射与提示状态。
 * @returns {object} 控制器
 */
export function createPressureTracker() {
  /** @type {Map<string, object>} sessionId → Session */
  const sessions = new Map()
  /** @type {Map<string, {level: number, compaction: number}>} 上次提示时的状态 */
  const lastNotified = new Map()
  /** @type {Map<string, number>} sessionId → 压缩次数 */
  const compactionCount = new Map()
  /** @type {Map<string, number>} sessionId → 本次对话基线（首次见到时的 token） */
  const baseline = new Map()

  return {
    /**
     * 记录一个 session 事件，顺带统计压缩。
     * @param {object} session session
     * @param {object} event 事件
     */
    observe(session, event) {
      const id = session?.id
      if (!id) return
      sessions.set(id, session)
      const type = event?.type
      if (typeof type === 'string' && type.startsWith('compaction/')) {
        if (type === 'compaction/summary' || type === 'compaction/end') {
          compactionCount.set(id, (compactionCount.get(id) ?? 0) + 1)
          // 压缩后允许重新提示一次
          lastNotified.delete(id)
        }
      }
    },

    /**
     * 取一个 agent 的上下文压力提示行。
     * @param {object} ctx 插件上下文
     * @param {string} agentId agent id
     * @returns {string} 提示行；不该提示时返回空串
     */
    line(ctx, agentId) {
      const meter = ctx.get('tokenMeter')
      if (!meter || !agentId) return ''
      const session = sessions.get(agentId)
      if (!session) return ''

      let pressure
      try {
        pressure = meter.contextPressure(session)
      } catch {
        return ''
      }
      const used = pressure?.pressureTokens
      const window = pressure?.contextWindow
      if (typeof used !== 'number' || typeof window !== 'number' || window <= 0) return ''

      if (!baseline.has(agentId)) baseline.set(agentId, used)

      const ratio = used / window
      const level = ratio >= URGENT_RATIO ? 2 : ratio >= WARN_RATIO ? 1 : 0
      if (level === 0) return ''

      const compaction = compactionCount.get(agentId) ?? 0
      const last = lastNotified.get(agentId)
      if (last && last.level === level && last.compaction === compaction) return ''

      lastNotified.set(agentId, { level, compaction })

      const usedK = Math.round(used / 1000)
      const windowK = Math.round(window / 1000)
      const pct = (ratio * 100).toFixed(0)

      if (level === 1) {
        return [
          `━━━ 上下文 ${usedK}K / ${windowK}K（${pct}%）｜ 压缩阈值 80% ━━━`,
          '💡 即将触发压缩，压缩后约 93% 的细节会丢（含所有决定和使用者原话）。',
          '   建议：现在导出备份到磁盘，压缩后细节还能查回来。',
          '   做法：在 dsh-file-outline 目录运行 node tools/export-transcript.mjs <会话id前缀> --group <分组名>',
          `   本会话 id：${agentId.replace(/^session-/, '').slice(0, 8)}`,
        ].join('\n')
      }
      return [
        `━━━ 上下文 ${usedK}K / ${windowK}K（${pct}%）｜ 已压缩 ${compaction} 次 ━━━`,
        '⚠️ 早期细节已被摘要替换（约 93% 丢失，决定类几乎全丢）。',
        '   原文备份在 .dsh-tree/<分组>/transcripts/ 下，需要细节时先读 LATEST.md：',
        '   outline(path="…/transcripts/LATEST.md")            → 看有哪些备份',
        '   outline(path="<备份文件>", keyword="关键词")         → 定位轮次',
        '   digest(path="<备份文件>", lines="A-B")             → 取原文',
      ].join('\n')
    },
  }
}

/**
 * 把提示行附加到一段输出末尾。
 * @param {string} text 原始输出
 * @param {string} note 提示行，可为空
 * @returns {string} 合并后的输出
 */
export function appendNote(text, note) {
  return note ? `${text}\n\n${note}` : text
}
