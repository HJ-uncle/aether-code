import { useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react'
import type { TurnOutputIdentity, TurnOutputMetrics, TurnOutputMetricsRecorder } from '../turn-output-metrics'
import { TURN_OUTPUT_SAMPLE_INTERVAL_MS } from '../turn-output-contract'
import type { TurnOutputMetrics as SyncedTurnOutputMetrics } from '@shared/turn-output'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { formatDuration, formatVisibleDuration, formatElapsedDuration, formatVisibleElapsedDuration, formatTimestamp, formatTokens, type UsageDetailBreakdownItem, type UsageDetailRow } from './usage'
import { usagePercentage } from './usage-percentage'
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
  return <>
    <div {...triggerProps} tabIndex={0} role="group" aria-label={`${detailLabel}：${percentage.value}`}
      className={`usage-detail__row usage-detail__row--interactive${indentClass}${row.group === 'cache' ? ' usage-detail__row--cache' : ''}${row.subtotal ? ' usage-detail__row--subtotal' : ''}`}>
      {row.subtotal ? null : <span aria-hidden="true" className={`usage-detail__bar usage-detail__bar--${row.group}`} />}
      <span className="usage-detail__label">{displayLabel}</span>
      <span className="usage-detail__value">{percentage.value}</span>
    </div>
    {tooltip}
  </>
}

function turnOutputSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} 秒`
}

function turnOutputSpeed(value: number): string {
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} Token/秒`
}

function legacyTurnOutputSpeed(value: number): string {
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} 字符/秒`
}

export function TurnUsage({
  tokens,
  summary,
  askedAt,
  startedAt,
  endedAt,
  model,
  streaming,
  turnOutput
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
  turnOutput?: {
    recorder: TurnOutputMetricsRecorder
    identity: TurnOutputIdentity
    runId?: string
    synced?: SyncedTurnOutputMetrics
  }
}): JSX.Element | null {
  const { settings } = useApp()
  const recorder = turnOutput?.recorder
  const { source, sessionId, turnId } = turnOutput?.identity ?? {}
  const identity = useMemo(() => source !== undefined && sessionId !== undefined && turnId !== undefined
    ? { source, sessionId, turnId } : undefined, [source, sessionId, turnId])
  const runId = turnOutput?.runId ?? ''
  const subscribe = useMemo(() => (listener: () => void) => recorder && identity
    ? recorder.subscribe(identity, listener) : () => {}, [recorder, identity])
  useSyncExternalStore(subscribe, () => recorder && identity ? recorder.snapshot(identity) : 0, () => 0)
  const [restored, setRestored] = useState<TurnOutputMetrics | undefined>()
  const synced = turnOutput?.synced
  const needsLocal = synced?.firstOutputMs === undefined || synced.sampleTokens === undefined
  useEffect(() => {
    if (!recorder || !identity || !needsLocal || !settings.showConversationUsage) return
    let active = true
    void recorder.read(identity).then(value => { if (active) setRestored(value) })
    return () => { active = false }
  }, [recorder, identity, runId, needsLocal, settings.showConversationUsage])
  const local = restored && restored.source === source && restored.sessionId === sessionId && restored.turnId === turnId &&
    (!('runId' in restored) || !restored.runId || restored.runId === runId) ? restored : undefined
  const localSample = local && 'sampleTokens' in local && local.sampleTokens !== undefined && local.sampleDurationMs !== undefined
    ? { sampleTokens: local.sampleTokens, sampleDurationMs: local.sampleDurationMs } : undefined
  const stored = synced && identity ? {
    ...localSample, ...synced, ...identity, runId, firstOutputMs: synced.firstOutputMs ?? local?.firstOutputMs
  } : local
  const output = recorder && identity ? recorder.presentation({ ...identity, runId }, stored) : {}
  const legacyAverage = output.averageTokensPerSecond === undefined && local && 'sampleCharacters' in local && local.sampleCharacters && local.sampleDurationMs
    ? local.sampleCharacters * 1000 / local.sampleDurationMs : undefined
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => setNow(Date.now()), TURN_OUTPUT_SAMPLE_INTERVAL_MS)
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
  const liveRate = streaming && output.liveTokensPerSecond !== undefined && output.liveTokensPerSecond > 0
    ? output.liveTokensPerSecond : undefined
  const averageRate = output.averageTokensPerSecond !== undefined && output.averageTokensPerSecond > 0
    ? output.averageTokensPerSecond : undefined
  const speed = streaming
    ? liveRate === undefined ? undefined : `≈ ${turnOutputSpeed(liveRate)}`
    : averageRate === undefined ? undefined : `平均 ≈ ${turnOutputSpeed(averageRate)}`
  const speedTitle = streaming ? '实时 Token 速度，每秒刷新，按可见正文估算' : '平均 Token 速度，按可见正文估算'
  const hasTotal = tokens > 0
  const hasFooterValue = hasTotal || duration !== null || speed !== undefined
  const hasBreakdownValue = summary.some(row => isVisibleUsageRow(row) &&
    (row.tokens > 0 || row.breakdown?.some(item => item.tokens > 0)))
  if (!hasFooterValue && output.firstOutputMs === undefined && legacyAverage === undefined && !hasBreakdownValue) return null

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
            {speed !== undefined ? <span className="turn-usage__speed" title={speedTitle}>{speed}</span> : null}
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
        <div className="usage-detail__row">
          <Icon name="clock-outline" size={16} className="usage-detail__icon" />
          <span className="usage-detail__label">首次 Token 等待</span>
          <span className="usage-detail__value" title={output.firstOutputMs === undefined ? '未记录首段正文的到达时间' : '从客户端发出请求到收到首段可见正文'}>{output.firstOutputMs === undefined ? '—' : turnOutputSeconds(output.firstOutputMs)}</span>
        </div>
        <div className="usage-detail__row">
          <Icon name="sync" size={16} className="usage-detail__icon" />
          <span className="usage-detail__label">平均 Token 速度</span>
          <span className="usage-detail__value" title={averageRate === undefined ? '缺少可用于测速的连续正文片段' : '按可见正文估算的 Token 数除以有效输出时长'}>{averageRate === undefined ? '—' : `≈ ${turnOutputSpeed(averageRate)}`}</span>
        </div>
        {liveRate !== undefined ? (
          <div className="usage-detail__row">
            <Icon name="sync" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">实时 Token 速度</span>
            <span className="usage-detail__value" title={speedTitle}>{speed}</span>
          </div>
        ) : null}
        {legacyAverage !== undefined ? (
          <div className="usage-detail__row">
            <Icon name="sync" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">平均字符速度</span>
            <span className="usage-detail__value">{legacyTurnOutputSpeed(legacyAverage)}</span>
          </div>
        ) : null}
      </div>
      {summary.some(isVisibleUsageRow) ? <UsageBreakdown summary={summary} total={tokens} /> : null}
    </Popover>
  )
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
      </div>
      <UsageBreakdown summary={summary} total={total} />
    </Popover>
  )
}

