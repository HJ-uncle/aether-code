import { useEffect, useMemo, useState, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { formatDuration, formatVisibleDuration, formatElapsedDuration, formatVisibleElapsedDuration, formatTimestamp, formatTokens, type UsageDetailBreakdownItem, type UsageDetailRow } from './usage'
import { overallCacheHitRate, usagePercentage, type OverallCacheHitRate } from './usage-percentage'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { useApp } from '@renderer/core/app-context'
import { sessionExecutionDuration, sessionExecutionTiming } from './session-duration'
import './conversation-usage.css'

/** 一轮问答的累计用量（并入最后一条 AI 消息底部的过程行） */
export type TurnUsageInfo = {
  tokens: number
  summary: UsageDetailRow[]
  askedAt: number
  startedAt?: number
  endedAt?: number
  model?: string
  streaming: boolean
}

/**
 * 一次用户提问的累计用量（挂在「用户提问 + 其后的全部 AI 输出」整段的末尾）
 *
 * 一轮对话里 Agent 会跑很多步（思考 → 执行命令 → 再思考 …），逐步显示 token
 * 会把消息流打成碎片。这里按用户消息切分，只在该轮结尾给一个累计值。
 *
 * 除了 token，还要回答"这一轮是什么时候问的、跑了多久、用的哪个模型" ——
 * 这三项是回顾历史时最常需要的上下文，缺了就得翻设置页去猜。
 *
 * 外观与顶部会话用量一致，那它就也得能点开 —— 长得一样却有的能点有的不能点，
 * 比不能点本身更让人困惑。明细由调用方传入本轮的汇总行。
 */
const VISIBLE_USAGE_LABELS = new Set([
  '累计输入 Prompt',
  '缓存命中',
  '缓存未命中',
  '输出 Completion',
  '子代理（已知用量）',
  '子代理'
])

function isVisibleUsageRow(row: UsageDetailRow): boolean {
  return !row.unknown && !row.subtotal && VISIBLE_USAGE_LABELS.has(row.label)
}

interface DisplayUsageRow {
  key: string
  row: UsageDetailRow
  displayLabel: string
  detailLabel: string
  indentLevel: 0 | 1 | 2
}

function breakdownItemToDisplayRow(parentLabel: string, item: UsageDetailBreakdownItem): DisplayUsageRow {
  const detailLabel = `${parentLabel} · ${item.label}`
  return {
    key: `${parentLabel}:${item.label}`,
    row: {
      label: detailLabel,
      group: item.group,
      tokens: item.tokens,
      child: true,
      ...(item.title ? { title: item.title } : {}),
      ...(item.shareOf !== undefined ? { shareOf: item.shareOf } : {})
    },
    displayLabel: item.label,
    detailLabel,
    indentLevel: item.child ? 2 : 1
  }
}

function UsageBreakdown({ summary, total }: { summary: UsageDetailRow[]; total: number }): JSX.Element {
  // Show only actual billing rows (input, cache hit, output, subagent + subagent breakdown) while keeping full accounting metadata in summary.
  const displayRows: DisplayUsageRow[] = []
  for (const rawRow of summary) {
    if (!isVisibleUsageRow(rawRow)) continue
    const row = rawRow.label === '子代理（已知用量）' ? { ...rawRow, label: '子代理' } : rawRow
    displayRows.push({
      key: row.label,
      row,
      displayLabel: row.label,
      detailLabel: row.label,
      indentLevel: row.child ? 1 : 0
    })
    if (row.breakdown?.length) {
      for (const item of row.breakdown) {
        displayRows.push(breakdownItemToDisplayRow(row.label, item))
      }
    }
  }
  return (
    <div className="usage-detail usage-detail--percentages">
      {displayRows.map(item => (
        <UsageBreakdownRow key={item.key} item={item} total={total} summary={summary} />
      ))}
    </div>
  )
}

function UsageBreakdownRow({ item, total, summary }: { item: DisplayUsageRow; total: number; summary: UsageDetailRow[] }): JSX.Element {
  const { row, displayLabel, detailLabel, indentLevel } = item
  const percentage = usagePercentage(row, total, summary)
  const tokensKnown = Number.isFinite(row.tokens) && row.tokens >= 0 && !row.unknown
  const { triggerProps, tooltip } = useHoverDetail<HTMLDivElement>({
    enabled: true,
    placement: 'side',
    sideAnchor: '.popover__panel',
    label: `${detailLabel}用量详情`,
    content: <div className="usage-detail-tip">
      <div className="usage-detail-tip__label">{detailLabel}</div>
      <div className="usage-detail-tip__amount">{tokensKnown ? <>{row.tokens.toLocaleString('en-US')} <span>tokens</span></> : '用量未报告'}</div>
      {percentage.reason ? <p className="usage-detail-tip__note">{percentage.reason}</p> : <>
        <div className="usage-detail-tip__ratio">占{percentage.basisLabel === '已知总用量' ? '当前显示用量' : percentage.basisLabel} <strong>{percentage.value}</strong></div>
        <div className="usage-detail-tip__base">计算基数：{percentage.basisTokens?.toLocaleString('en-US')} tokens</div>
      </>}
      {row.breakdown?.length ? (
        <div className="usage-detail-tip__breakdown">
          {row.breakdown.map(entry => (
            <div key={entry.label} className={`usage-detail-tip__item${entry.child ? ' usage-detail-tip__item--child' : ''}${entry.group === 'cache' ? ' usage-detail-tip__item--cache' : ''}`}>
              <span aria-hidden="true" className={`usage-detail__bar usage-detail__bar--${entry.group}`} />
              <span className="usage-detail-tip__item-label">{entry.label}</span>
              <span className="usage-detail-tip__item-value">{entry.tokens.toLocaleString('en-US')} tokens</span>
            </div>
          ))}
        </div>
      ) : null}
      {row.title ? <p className="usage-detail-tip__note">{row.title}</p> : null}
    </div>
  })
  const indentClass = indentLevel === 2
    ? ' usage-detail__row--child usage-detail__row--nested'
    : indentLevel === 1
      ? ' usage-detail__row--child'
      : ''
  const formattedTokens = tokensKnown ? formatTokens(row.tokens) : '—'
  return <>
    <div {...triggerProps} tabIndex={0} role="group" aria-label={`${detailLabel}：${tokensKnown ? `${formattedTokens} tokens，` : ''}${percentage.value}`}
      className={`usage-detail__row usage-detail__row--interactive${indentClass}${row.group === 'cache' ? ' usage-detail__row--cache' : ''}${row.subtotal ? ' usage-detail__row--subtotal' : ''}`}>
      {row.subtotal ? null : <span aria-hidden="true" className={`usage-detail__bar usage-detail__bar--${row.group}`} />}
      <span className="usage-detail__label">{displayLabel}</span>
      <span className="usage-detail__metrics">
        {/* 数值在前、百分比胶囊靠行尾：两列各自对齐，扫读时先看绝对量再看占比。 */}
        <span className="usage-detail__tokens">{formattedTokens}</span>
        <span className="usage-detail__value usage-detail__percent">{percentage.value}</span>
      </span>
    </div>
    {tooltip}
  </>
}

export function TurnUsage({
  tokens,
  summary,
  askedAt,
  startedAt,
  endedAt,
  model,
  streaming
}: {
  tokens: number
  summary: UsageDetailRow[]
  /** 用户提问时刻（epoch ms） */
  askedAt: number
  /** 本轮开始时刻；缺失表示尚未开始 */
  startedAt?: number
  /** 本轮结束时刻；缺失表示仍在进行中 */
  endedAt?: number
  /** 本轮使用的模型 id */
  model?: string
  /** 是否仍在输出：进行中用「当前时刻」估算已用时长 */
  streaming: boolean
}): JSX.Element | null {
  const { settings } = useApp()
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [streaming])

  const end = streaming ? now : endedAt
  if (!settings.showConversationUsage) {
    const duration = formatVisibleDuration(startedAt, end)
    if (!duration) return null
    return (
      <div className="turn-usage turn-usage--duration-only" aria-label={`本轮使用时间 ${duration}`} title="本轮累计执行用时">
        <Icon name="clock-outline" size={13} className="turn-usage__duration-icon" aria-hidden="true" />
        <span className="turn-usage__duration-value">{duration}</span>
      </div>
    )
  }

  const duration = formatDuration(startedAt, end)
  const stamp = formatTimestamp(askedAt)
  const hasTotal = tokens > 0
  const hasFooterValue = hasTotal || duration !== null
  const hasBreakdownValue = summary.some(row => isVisibleUsageRow(row) &&
    (row.tokens > 0 || row.breakdown?.some(item => item.tokens > 0)))
  if (!hasFooterValue && !hasBreakdownValue) return null

  return (
    <Popover
      className="turn-usage"
      label="本次问答用量"
      // 向上弹：每轮用量贴在消息流末尾，向下弹会盖住即将输入的区域
      placement="up"
      align="start"
      width={320}
      trigger={({ open }) => (
        <button
          type="button"
          className={`turn-usage__trigger${open ? ' is-open' : ''}`}
          title="查看本次问答的时间、耗时与 Token 明细"
        >
          <Icon name="model" size={16} />
          <span className="turn-usage__text">
            {hasTotal ? (
              <span className="turn-usage__tokens">
                <span className="turn-usage__value">{formatTokens(tokens)}</span>
                <span className="turn-usage__unit">tokens</span>
              </span>
            ) : null}
            {duration ? <span className="turn-usage__time" title="任务耗时">{duration}</span> : null}
            {!hasFooterValue ? <span>问答用量</span> : null}
          </span>
        </button>
      )}
    >
      <div className="usage-popover__head">
        <span className="usage-popover__title">本次问答</span>
        {stamp ? <span className="usage-popover__meta">{stamp}</span> : null}
      </div>
      <div className="usage-popover__total">
        {hasTotal ? <>
          <span className="usage-popover__total-value" title={`${tokens.toLocaleString('en-US')} tokens`}>{formatTokens(tokens)}</span>
          <span className="usage-popover__total-unit">tokens</span>
        </> : <span className="usage-popover__total-unit">总 Token 未报告</span>}
        {duration ? <span className="usage-popover__meta">耗时 {duration}</span> : null}
      </div>
      <div className="usage-detail usage-detail--meta">
        {model ? (
          <div className="usage-detail__row usage-detail__row--model">
            <Icon name="model" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">模型</span>
            <span className="usage-detail__value">{model}</span>
          </div>
        ) : null}
        {stamp ? (
          <div className="usage-detail__row">
            <Icon name="clock-outline" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">对话时间</span>
            <span className="usage-detail__value">{stamp}</span>
          </div>
        ) : null}
        {duration ? (
          <div className="usage-detail__row">
            <Icon name="sync" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">任务耗时</span>
            <span className="usage-detail__value">{duration}</span>
          </div>
        ) : null}
      </div>
      {summary.some(isVisibleUsageRow) ? <UsageBreakdown summary={summary} total={tokens} /> : null}
    </Popover>
  )
}

function OverallCacheHitBadge({ rate }: { rate: OverallCacheHitRate }): JSX.Element {
  const { triggerProps, tooltip } = useHoverDetail<HTMLDivElement>({
    enabled: true,
    placement: 'side',
    sideAnchor: '.popover__panel',
    label: '总缓存命中率详情',
    content: <div className="usage-detail-tip">
      <div className="usage-detail-tip__label">总缓存命中率</div>
      <div className="usage-detail-tip__amount">{rate.value}</div>
      <div className="usage-detail-tip__ratio">
        命中 <strong>{rate.hitTokens.toLocaleString('en-US')}</strong> <span>tokens</span>
      </div>
      <div className="usage-detail-tip__base">
        总输入：{rate.inputTokens.toLocaleString('en-US')} tokens
      </div>
      {rate.hasSubagent ? (
        <div className="usage-detail-tip__breakdown">
          <div className="usage-detail-tip__item usage-detail-tip__item--cache">
            <span aria-hidden="true" className="usage-detail__bar usage-detail__bar--cache" />
            <span className="usage-detail-tip__item-label">主代理</span>
            <span className="usage-detail-tip__item-value">
              {formatTokens(rate.mainHitTokens)} / {formatTokens(rate.mainInputTokens)}
            </span>
          </div>
          <div className="usage-detail-tip__item">
            <span aria-hidden="true" className="usage-detail__bar usage-detail__bar--subagent" />
            <span className="usage-detail-tip__item-label">子代理</span>
            <span className="usage-detail-tip__item-value">
              {formatTokens(rate.subagentHitTokens)} / {formatTokens(rate.subagentInputTokens)}
            </span>
          </div>
        </div>
      ) : null}
      <p className="usage-detail-tip__note">
        {rate.hasSubagent ? '全会话合算：含主代理与子代理输入。' : '主代理缓存命中占累计输入比例。'}
      </p>
    </div>
  })
  return <>
    <div
      {...triggerProps}
      tabIndex={0}
      role="group"
      aria-label={`总缓存命中率：${rate.value}，命中 ${formatTokens(rate.hitTokens)} / 总输入 ${formatTokens(rate.inputTokens)}`}
      className="usage-popover__cache-rate"
    >
      <span className="usage-popover__cache-rate-label">缓存命中</span>
      <span className="usage-popover__cache-rate-value">{rate.value}</span>
    </div>
    {tooltip}
  </>
}

/**
 * 页脚会话用量仪表
 *
 * 只统计整条会话的累计值 —— 会话可能先后用到多个模型，因此不显示模型名，
 * 时间仅累计已加载轮次的执行区间，不能用首尾跨度推算，避免计入轮间空闲。
 * 触发区用胶囊按钮，明细走锚定在按钮上方的浮层，
 * 符合 macOS 里「状态项 → 向上弹出 popover」的惯例。
 */
export function UsageMeter({
  total,
  rounds,
  summary,
  messages
}: {
  total: number
  rounds: number
  summary: UsageDetailRow[]
  messages: readonly ChatMessage[]
}): JSX.Element | null {
  const { settings } = useApp()
  const timing = useMemo(() => sessionExecutionTiming(messages), [messages])
  const active = timing.intervals.some(interval => interval.end === undefined)
  const [clock, setClock] = useState(() => ({ timing, now: Date.now() }))
  // Switching tasks must not reuse an earlier task's last clock tick.
  const now = clock.timing === timing ? clock.now : Date.now()

  useEffect(() => {
    if (!active || !settings.showConversationUsage) return
    const timer = window.setInterval(() => setClock({ timing, now: Date.now() }), 1000)
    return () => window.clearInterval(timer)
  }, [timing, active, settings.showConversationUsage])

  const duration = settings.showConversationUsage
    ? formatElapsedDuration(sessionExecutionDuration(timing, now))
    : formatVisibleElapsedDuration(sessionExecutionDuration(timing, now))
  const durationTitle = '已加载轮次的累计执行用时，含轮内等待，不含轮间空闲；并行时段只计算一次。' +
    (timing.incomplete ? '部分历史记录缺少起止时间，未计入用时。' : '')

  const cacheHitRate = useMemo(() => overallCacheHitRate(summary), [summary])

  if (!settings.showConversationUsage) return null

  return (
    <Popover
      className="usage-meter"
      label="会话用量明细"
      placement="down"
      align="end"
      width={320}
      trigger={({ open }) => (
        <button
          type="button"
          className={`usage-meter__trigger${open ? ' is-open' : ''}`}
          title="查看本会话的 Token 明细"
        >
          <Icon name="model" size={16} />
          <span className="usage-meter__tokens">{formatTokens(total)}</span>
          <span className="usage-meter__unit">tokens</span>
          {duration ? <span className="usage-meter__time" title={durationTitle}>{timing.incomplete ? '≥' : ''}{duration}</span> : null}
        </button>
      )}
    >
      <div className="usage-popover__head">
        <span className="usage-popover__title">本会话用量</span>
        <span className="usage-popover__meta" title={durationTitle}>
          已加载 {rounds} 轮{duration ? ` · 累计 ${timing.incomplete ? '≥' : ''}${duration}` : ''}
        </span>
      </div>
      <div className="usage-popover__total">
        <span className="usage-popover__total-value" title={`${total.toLocaleString('en-US')} tokens`}>{formatTokens(total)}</span>
        <span className="usage-popover__total-unit">tokens</span>
        {cacheHitRate ? <OverallCacheHitBadge rate={cacheHitRate} /> : null}
      </div>
      <UsageBreakdown summary={summary} total={total} />
    </Popover>
  )
}

