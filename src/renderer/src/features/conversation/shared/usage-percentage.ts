import type { UsageDetailRow } from './usage'

export interface UsagePercentage {
  value: string
  basisLabel: string
  basisTokens: number | null
  reason?: string
}

export interface OverallCacheHitRate {
  value: string
  hitTokens: number
  inputTokens: number
  mainHitTokens: number
  mainInputTokens: number
  subagentHitTokens: number
  subagentInputTokens: number
  hasSubagent: boolean
}

function formatPercentValue(numerator: number, denominator: number): string {
  const percent = numerator / denominator * 100
  return numerator > 0 && percent < 0.1 ? '<0.1%' : `${Number(percent.toFixed(1))}%`
}

function validTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * 全会话总缓存命中率：(主代理缓存命中 + 子代理缓存命中) / (主代理输入 + 子代理输入)。
 * 无有效输入或数据异常（命中大于输入）时返回 null，避免展示虚假比例。
 */
export function overallCacheHitRate(summary: readonly UsageDetailRow[]): OverallCacheHitRate | null {
  let mainInputTokens = 0
  let mainHitTokens = 0
  let subagentInputTokens = 0
  let subagentHitTokens = 0

  for (const row of summary) {
    if (row.unknown || row.subtotal) continue
    if (row.label === '累计输入 Prompt') {
      mainInputTokens += validTokenCount(row.tokens)
    } else if (row.label === '缓存命中' && row.group === 'cache') {
      mainHitTokens += validTokenCount(row.tokens)
    } else if (row.label === '子代理' || row.label === '子代理（已知用量）') {
      for (const item of row.breakdown ?? []) {
        if (item.group === 'input' && !item.child) {
          subagentInputTokens += validTokenCount(item.tokens)
        } else if (item.group === 'cache') {
          subagentHitTokens += validTokenCount(item.tokens)
        }
      }
    }
  }

  const inputTokens = mainInputTokens + subagentInputTokens
  const hitTokens = mainHitTokens + subagentHitTokens
  if (inputTokens <= 0 || hitTokens > inputTokens) return null

  return {
    value: formatPercentValue(hitTokens, inputTokens),
    hitTokens,
    inputTokens,
    mainHitTokens,
    mainInputTokens,
    subagentHitTokens,
    subagentInputTokens,
    hasSubagent: subagentInputTokens > 0 || subagentHitTokens > 0
  }
}

/** Percentages describe the row's declared billing scope. Older child rows
 * without denominator metadata cannot safely fall back to the overall total. */
export function usagePercentage(
  row: UsageDetailRow,
  total: number,
  summary: readonly UsageDetailRow[]
): UsagePercentage {
  const defaultLabel = row.child
    ? row.group === 'output' ? '累计输出' : '累计输入'
    : summary.some(item => item.unknown) ? '已知总用量' : '总用量'
  const basisLabel = row.shareOf?.label || defaultLabel
  const denominator = row.shareOf === undefined ? row.child ? null : total : row.shareOf?.tokens ?? null
  const basisTokens = denominator !== null && Number.isFinite(denominator) && denominator >= 0 ? denominator : null
  const base = { basisLabel, basisTokens }

  if (row.unknown) return { ...base, value: '未知', reason: '此项用量尚未完整报告，无法计算占比。' }
  if (!Number.isFinite(row.tokens) || row.tokens < 0) {
    return { ...base, value: '—', reason: '此项用量不是有效的非负数，无法计算占比。' }
  }
  if (denominator === null) {
    return { ...base, value: '—', reason: `缺少可核对的${basisLabel}，无法计算占比。` }
  }
  if (!Number.isFinite(denominator) || denominator < 0) {
    return { ...base, value: '—', reason: `${basisLabel}不是有效的非负数，无法计算占比。` }
  }
  if (denominator === 0) return { ...base, value: '—', reason: `${basisLabel}为 0，无法计算占比。` }
  if (row.tokens > denominator) {
    return { ...base, value: '—', reason: `此项用量超过${basisLabel}，无法确认占比。` }
  }
  return { ...base, value: formatPercentValue(row.tokens, denominator) }
}
