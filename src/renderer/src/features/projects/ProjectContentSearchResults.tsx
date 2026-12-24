import { ErrorText } from '@renderer/ui/ErrorText'
import { useLayoutEffect, useMemo, useRef, type JSX } from 'react'
import {
  resolveConversationSearchCaseSensitive,
  sliceHighlightedText,
  type ConversationSearchCaseMode,
  type ConversationSearchHighlightTarget,
  type ConversationSearchHit,
  type ConversationSearchMatchMode,
  type ConversationSearchRoleFilter,
  type ConversationSearchSnippet,
  type ConversationSearchSort,
  type ConversationSearchTimePreset
} from '@renderer/core/engine/conversation-search-contract'
import type { ConversationSearchState } from '@renderer/core/engine/useConversationSearch'
import { Icon } from '@renderer/ui/icons'
import { Select, type SelectOption } from '@renderer/ui/Select'
import type { MessageRevealTarget } from '../sessions/conversation-fork'
import type { SessionTask } from '../sessions/state'
import { matchTitleFastLane } from './title-fast-lane'

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const MAX_SESSION_FILTER_OPTIONS = 100

const TIME_PRESET_OPTIONS: SelectOption[] = [
  { value: 'all', label: '全部时间' },
  { value: '24h', label: '近 24 小时' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' }
]

const SORT_OPTIONS: SelectOption[] = [
  { value: 'recent', label: '最近命中', description: '按会话内最近一次命中的消息时间排序' },
  { value: 'matches', label: '命中最多', description: '优先显示命中次数最多的会话' },
  { value: 'relevance', label: '相关性', description: '结合全文索引相关性与命中密度排序' }
]

const ROLE_OPTIONS: ReadonlyArray<{ value: ConversationSearchRoleFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'user', label: '用户' },
  { value: 'assistant', label: '助手' }
]

function isTimePreset(value: string): value is ConversationSearchTimePreset {
  return value === 'all' || value === '24h' || value === '7d' || value === '30d'
}

function isSortMode(value: string): value is ConversationSearchSort {
  return value === 'recent' || value === 'matches' || value === 'relevance'
}

function buildRevealTarget(
  hit: ConversationSearchHit,
  snippet?: ConversationSearchSnippet,
  highlight?: Omit<ConversationSearchHighlightTarget, 'snippetText'>
): MessageRevealTarget | undefined {
  const messageId = snippet?.messageId ?? hit.messageId
  const turnId = snippet?.turnId ?? hit.turnId
  const runId = snippet?.runId ?? hit.runId
  const role = snippet?.role ?? hit.role
  if (!messageId && !turnId && !runId) return undefined
  const trimmedQuery = highlight?.query.trim()
  return {
    ...(messageId ? { messageId } : {}),
    ...(role ? { role } : {}),
    ...(role === 'assistant' && messageId ? { assistantMessageId: messageId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(runId ? { runId } : {}),
    ...(trimmedQuery
      ? {
          highlight: {
            query: trimmedQuery,
            matchMode: highlight!.matchMode,
            caseMode: highlight!.caseMode,
            ...(snippet?.text ? { snippetText: snippet.text } : {})
          }
        }
      : {})
  }
}

function completenessLabel(completeness: ConversationSearchHit['completeness']): string | null {
  if (completeness === 'sqlite_compacted') return '已压缩投影'
  if (completeness === 'partial_read') return '部分读取'
  return null
}

function HighlightedSnippet({ snippet }: { snippet: ConversationSearchSnippet }): JSX.Element {
  const parts = sliceHighlightedText(snippet.text, snippet.matchRanges)
  return <span className="work-content-search__snippet-text">
    {parts.map((part, index) => part.highlighted
      ? <mark key={index} className="work-content-search__mark">{part.text}</mark>
      : <span key={index}>{part.text}</span>)}
  </span>
}

function HighlightedInlineText({
  text,
  ranges
}: {
  text: string
  ranges: ReadonlyArray<readonly [number, number]>
}): JSX.Element {
  const parts = sliceHighlightedText(text, ranges as Array<[number, number]>)
  return <>
    {parts.map((part, index) => part.highlighted
      ? <mark key={index} className="work-content-search__mark">{part.text}</mark>
      : <span key={index}>{part.text}</span>)}
  </>
}

export function ProjectContentSearchResults({
  query,
  scopeLabel,
  scopeTasks = [],
  selectedSessionId = '',
  onSelectSession,
  timePreset = 'all',
  onTimePresetChange,
  sinceMs,
  untilMs,
  roleFilter = 'all',
  onRoleFilterChange,
  sort = 'recent',
  onSortChange,
  onResetFilters,
  matchMode = 'literal',
  caseMode = 'smart',
  ready,
  state,
  tasksById,
  initialScrollTop = 0,
  scrollResetKey,
  onScrollTopChange,
  onOpenTask
}: {
  query: string
  scopeLabel: string
  scopeTasks?: readonly SessionTask[]
  selectedSessionId?: string
  onSelectSession?: (sessionId: string) => void
  timePreset?: ConversationSearchTimePreset
  onTimePresetChange?: (preset: ConversationSearchTimePreset) => void
  sinceMs?: number
  untilMs?: number
  roleFilter?: ConversationSearchRoleFilter
  onRoleFilterChange?: (role: ConversationSearchRoleFilter) => void
  sort?: ConversationSearchSort
  onSortChange?: (sort: ConversationSearchSort) => void
  onResetFilters?: () => void
  matchMode?: ConversationSearchMatchMode
  caseMode?: ConversationSearchCaseMode
  ready: boolean
  state: ConversationSearchState
  tasksById: ReadonlyMap<string, SessionTask>
  initialScrollTop?: number
  scrollResetKey?: string
  onScrollTopChange?: (scrollTop: number) => void
  onOpenTask: (id: string, reveal?: MessageRevealTarget) => void
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const initialScrollAppliedRef = useRef(false)
  const prevResetKeyRef = useRef(scrollResetKey)
  const fastLaneMatches = useMemo(() => {
    if (state.validationError) return []
    return matchTitleFastLane({
      query,
      tasks: scopeTasks,
      contentHits: state.hits,
      selectedSessionId,
      roleFilter,
      matchMode,
      caseMode,
      sinceMs,
      untilMs
    })
  }, [query, scopeTasks, state.hits, state.validationError, selectedSessionId, roleFilter, matchMode, caseMode, sinceMs, untilMs])
  const hasHits = state.hits.length > 0 || fastLaneMatches.length > 0
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (scrollResetKey !== undefined && prevResetKeyRef.current !== scrollResetKey) {
      prevResetKeyRef.current = scrollResetKey
      initialScrollAppliedRef.current = true
      if (el) el.scrollTop = 0
      onScrollTopChange?.(0)
      return
    }
    if (!el || initialScrollAppliedRef.current) return
    initialScrollAppliedRef.current = true
    if (initialScrollTop > 0) el.scrollTop = initialScrollTop
  }, [hasHits, initialScrollTop, scrollResetKey, onScrollTopChange])
  const scanned = state.progress?.scannedSessions ?? state.progress?.scanned ?? 0
  const total = state.progress?.totalSessions ?? state.progress?.total ?? 0
  const progressPercent = total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 0
  const showScanningEmpty = state.status === 'scanning' && state.hits.length === 0 && fastLaneMatches.length === 0
  const showScanningBanner = state.status === 'scanning' && state.hits.length === 0 && fastLaneMatches.length > 0
  const effectiveCaseSensitive = resolveConversationSearchCaseSensitive(query, matchMode, caseMode)
  const hasActiveFilter = Boolean(selectedSessionId) || timePreset !== 'all' || roleFilter !== 'all'
  const showControls = Boolean(onSelectSession || onTimePresetChange || onRoleFilterChange || onSortChange)

  const sessionOptions = useMemo<SelectOption[]>(() => {
    const items: SelectOption[] = [{ value: '', label: `全部会话 (${scopeTasks.length})` }]
    const capped = scopeTasks.slice(0, MAX_SESSION_FILTER_OPTIONS)
    let includesSelected = !selectedSessionId
    for (const task of capped) {
      if (task.id === selectedSessionId) includesSelected = true
      items.push({
        value: task.id,
        label: task.title || task.id,
        ...(task.updatedAt ? { description: dateFormatter.format(task.updatedAt) } : {})
      })
    }
    if (!includesSelected && selectedSessionId) {
      const selectedTask = scopeTasks.find(task => task.id === selectedSessionId) ?? tasksById.get(selectedSessionId)
      items.push({
        value: selectedSessionId,
        label: selectedTask?.title || selectedSessionId,
        ...(selectedTask?.updatedAt ? { description: dateFormatter.format(selectedTask.updatedAt) } : {})
      })
    }
    return items
  }, [scopeTasks, selectedSessionId, tasksById])

  const selectedSessionLabel = selectedSessionId
    ? (tasksById.get(selectedSessionId)?.title || selectedSessionId)
    : '全部会话'

  const modeTags = [
    matchMode === 'regex' ? '正则' : null,
    caseMode === 'sensitive'
      ? '区分大小写'
      : caseMode === 'smart'
        ? (effectiveCaseSensitive ? '智能大小写（区分）' : '智能大小写')
        : null
  ].filter(Boolean)

  if (!ready) {
    return <section className="work-content-search" aria-label="对话内容搜索结果">
      <div className="work-content-search__empty" role="status">
        <Icon name="search" size={28} />
        <strong>等待引擎连接</strong>
        <p>引擎就绪后即可检索「{scopeLabel}」中的历史对话内容。</p>
      </div>
    </section>
  }

  return <section className="work-content-search" aria-label="对话内容搜索结果">
    <header className="work-content-search__header">
      <div className="work-content-search__heading">
        <h2>对话内容搜索</h2>
        <p className="work-content-search__meta">
          <span>范围：{scopeLabel}</span>
          <span>·</span>
          <span>关键词：“{query}”</span>
          {modeTags.length > 0 && <><span>·</span><span>{modeTags.join(' / ')}</span></>}
          {state.hits.length > 0 && <><span>·</span><span>命中 {state.hits.length} 个会话</span></>}
          {fastLaneMatches.length > 0 && <><span>·</span><span>标题即时命中 {fastLaneMatches.length} 个</span></>}
          {total > 0 && <><span>·</span><span>已扫描 {scanned}/{total}</span></>}
        </p>
      </div>
      {state.status === 'scanning' && <button type="button" className="btn btn--ghost" onClick={state.cancel}>
        停止扫描
      </button>}
    </header>

    {showControls && <div className="work-content-search__toolbar" role="toolbar" aria-label="搜索筛选与排序">
      <div className="work-content-search__filters">
        {onSelectSession && scopeTasks.length > 0 && (
          <Select
            ariaLabel="按会话筛选"
            title="按会话筛选"
            value={selectedSessionId}
            triggerLabel={selectedSessionLabel}
            options={sessionOptions}
            onChange={onSelectSession}
            width={240}
            className="work-content-search__select work-content-search__select--session"
          />
        )}
        {onTimePresetChange && (
          <Select
            ariaLabel="按时间范围筛选"
            title="按时间范围筛选"
            value={timePreset}
            options={TIME_PRESET_OPTIONS}
            onChange={value => { if (isTimePreset(value)) onTimePresetChange(value) }}
            width={140}
            className="work-content-search__select"
          />
        )}
        {onRoleFilterChange && (
          <div className="work-content-search__role-group" role="group" aria-label="按角色筛选">
            {ROLE_OPTIONS.map(option => (
              <button
                key={option.value}
                type="button"
                aria-pressed={roleFilter === option.value}
                onClick={() => onRoleFilterChange(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
        {hasActiveFilter && onResetFilters && (
          <button type="button" className="work-content-search__reset" onClick={onResetFilters}>
            重置筛选
          </button>
        )}
      </div>
      {onSortChange && (
        <Select
          ariaLabel="结果排序"
          title="结果排序"
          value={sort}
          options={SORT_OPTIONS}
          onChange={value => { if (isSortMode(value)) onSortChange(value) }}
          width={210}
          align="end"
          className="work-content-search__select work-content-search__sort"
        />
      )}
    </div>}

    {(state.truncated || state.timedOut || state.incompleteSessions > 0) && <div className="work-content-search__notice" role="status">
      <Icon name="info" size={14} />
      <span>
        {[
          state.timedOut && '扫描已达单次时限，仅展示已扫描到的结果',
          state.truncated && '结果已达本页上限',
          state.incompleteSessions > 0 && `有 ${state.incompleteSessions} 个会话为压缩投影或部分读取，早期内容可能未完整覆盖`
        ].filter(Boolean).join('；')}。
      </span>
    </div>}

    {state.status === 'error' && state.error && <div className="work-content-search__empty" role="alert">
      <Icon name="warning" size={28} />
      <strong>{state.validationError ? '正则表达式无效' : '搜索失败'}</strong>
      <p><ErrorText message={state.error} /></p>
    </div>}

    {showScanningEmpty && <div className="work-content-search__scanning" role="status">
      <Icon name="search" size={28} />
      <strong>搜索中…</strong>
      <p>正在扫描「{scopeLabel}」的会话内容</p>
      <div className="work-content-search__progress-bar" aria-hidden="true">
        <div className="work-content-search__progress-fill" style={{ width: `${progressPercent}%` }} />
      </div>
      <span className="work-content-search__progress-text">
        {total > 0 ? `已扫描 ${scanned}/${total} 个会话` : '正在准备会话列表…'}
      </span>
    </div>}

    {state.status === 'done' && state.hits.length === 0 && fastLaneMatches.length === 0 && <div className="work-content-search__empty" role="status">
      <Icon name="search" size={28} />
      <strong>未找到匹配的对话内容</strong>
      <p>
        {hasActiveFilter
          ? `当前筛选条件下在「${scopeLabel}」中没有找到包含“${query}”的历史消息，可放宽筛选条件或更换关键词。`
          : `在「${scopeLabel}」中没有找到包含“${query}”的历史消息，试试其他关键词或切换项目范围。`}
      </p>
      {hasActiveFilter && onResetFilters && (
        <button type="button" className="btn btn--ghost" onClick={onResetFilters}>重置筛选</button>
      )}
    </div>}

    {hasHits && <div ref={scrollRef} className="work-content-search__scroll"
      onScroll={onScrollTopChange ? event => onScrollTopChange(event.currentTarget.scrollTop) : undefined}>
      {showScanningBanner && <div className="work-content-search__fast-status" role="status">
        <Icon name="search" size={14} />
        <span>正在继续扫描历史对话正文{total > 0 ? `（已扫描 ${scanned}/${total}）` : '…'}</span>
      </div>}
      {fastLaneMatches.length > 0 && <div className="work-content-search__fast-lane" aria-label="标题即时匹配">
        <div className="work-content-search__fast-lane-head">
          <span>标题 / 路径即时匹配</span>
          <span>{fastLaneMatches.length} 个会话</span>
        </div>
        <ul className="work-content-search__fast-lane-list">
          {fastLaneMatches.map(item => (
            <li key={item.task.id}>
              <button
                type="button"
                className="work-content-search__fast-lane-item"
                onClick={() => onOpenTask(item.task.id)}
              >
                <Icon name="chat" size={14} />
                <span className="work-content-search__fast-lane-title">
                  {item.matchedField === 'title'
                    ? <HighlightedInlineText text={item.task.title || item.task.id} ranges={item.matchRanges} />
                    : (item.task.title || item.task.id)}
                </span>
                {item.matchedField === 'path' && item.task.workspacePath && (
                  <span className="work-content-search__fast-lane-path" title={item.task.workspacePath}>
                    <HighlightedInlineText text={item.task.workspacePath} ranges={item.matchRanges} />
                  </span>
                )}
                <span className="work-content-search__badge">{item.matchedField === 'title' ? '标题命中' : '路径命中'}</span>
                {item.task.updatedAt ? <time dateTime={new Date(item.task.updatedAt).toISOString()}>{dateFormatter.format(item.task.updatedAt)}</time> : null}
              </button>
            </li>
          ))}
        </ul>
      </div>}
      {state.status === 'done' && state.hits.length === 0 && fastLaneMatches.length > 0 && (
        <p className="work-content-search__fast-lane-note" role="status">
          历史消息正文中没有找到“{query}”，以上为当前范围内标题或路径匹配的会话。
        </p>
      )}
      {state.hits.length > 0 && <ul className="work-content-search__list">
        {state.hits.map((hit, hitIndex) => {
          const task = tasksById.get(hit.sessionId)
          const title = task?.title || hit.sessionTitle || hit.sessionId
          const matchCount = hit.totalMatches ?? hit.snippets.length
          const badge = completenessLabel(hit.completeness)
          const firstSnippet = hit.snippets[0]
          const matchedAt = hit.latestMatchedAt ?? firstSnippet?.createdAt ?? task?.updatedAt ?? hit.timestamp
          return <li key={`${hit.sessionId}:${hitIndex}`} className="work-content-search__group">
            <button type="button" className="work-content-search__group-header"
              onClick={() => onOpenTask(hit.sessionId, buildRevealTarget(hit, firstSnippet, { query, matchMode, caseMode }))}>
              <Icon name="chat" size={15} />
              <span className="work-content-search__group-title">{title}</span>
              {badge && <span className="work-content-search__badge">{badge}</span>}
              <span className="work-content-search__count">{matchCount} 处{hit.moreHitsInSession ? '+' : ''}</span>
              {matchedAt ? <time dateTime={new Date(matchedAt).toISOString()}>{dateFormatter.format(matchedAt)}</time> : null}
            </button>
            <ul className="work-content-search__snippets">
              {hit.snippets.map((snippet, snippetIndex) => {
                const role = snippet.role ?? hit.role ?? 'assistant'
                return <li key={`${snippet.messageId ?? snippetIndex}`}>
                  <button type="button" className="work-content-search__snippet"
                    onClick={() => onOpenTask(hit.sessionId, buildRevealTarget(hit, snippet, { query, matchMode, caseMode }))}>
                    <span className="work-content-search__role" data-role={role}>
                      {role === 'user' ? '用户' : '助手'}
                    </span>
                    <HighlightedSnippet snippet={snippet} />
                  </button>
                </li>
              })}
            </ul>
          </li>
        })}
      </ul>}
      {state.hasMore && <button type="button" className="work-project-detail__more"
        disabled={state.status === 'scanning'} onClick={state.loadMore}>
        {state.status === 'scanning' ? '正在继续扫描…' : '继续扫描更多会话'}
      </button>}
    </div>}
  </section>
}
