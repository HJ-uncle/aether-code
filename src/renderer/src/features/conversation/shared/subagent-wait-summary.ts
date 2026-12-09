/** Targets describe the wait/cancel selector, not its outcome. Keep the same label
 * while the receipt streams, times out or settles; opaque run IDs are not task names. */
export function subagentWaitSummary(argsJson: string): string {
  try {
    const raw: unknown = JSON.parse(argsJson)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
    const args = raw as Record<string, unknown>
    const hasAll = Object.hasOwn(args, 'all')
    const hasRunId = Object.hasOwn(args, 'runId')
    const hasRunIds = Object.hasOwn(args, 'runIds')
    const selectorCount = Number(hasAll) + Number(hasRunId) + Number(hasRunIds)
    if (selectorCount !== 1) return ''
    if (hasAll) return args.all === true ? '当前全部任务' : ''
    if (hasRunIds) {
      if (!Array.isArray(args.runIds)
        || args.runIds.length < 1 || args.runIds.length > 8
        || !args.runIds.every(id => typeof id === 'string' && id.trim())) return ''
      const ids = args.runIds.map(id => (id as string).trim())
      return new Set(ids).size === ids.length ? `${ids.length} 个任务` : ''
    }
    return typeof args.runId === 'string' && args.runId.trim() ? '1 个任务' : ''
  } catch { return '' }
}
