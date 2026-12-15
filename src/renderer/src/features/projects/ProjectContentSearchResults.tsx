import type { JSX } from 'react'
import { sliceHighlightedText, type ConversationSearchHit, type ConversationSearchSnippet } from '@renderer/core/engine/conversation-search-contract'
import type { ConversationSearchState } from '@renderer/core/engine/useConversationSearch'
import { Icon } from '@renderer/ui/icons'
import type { MessageRevealTarget } from '../sessions/conversation-fork'
import type { SessionTask } from '../sessions/state'

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function buildRevealTarget(hit: ConversationSearchHit, snippet?: ConversationSearchSnippet): MessageRevealTarget | undefined {
  const messageId = snippet?.messageId ?? hit.messageId
  const turnId = snippet?.turnId ?? hit.turnId
  const runId = snippet?.runId ?? hit.runId
  const role = snippet?.role ?? hit.role
  if (!messageId && !turnId && !runId) return undefined
  return {
    ...(messageId ? { messageId } : {}),
    ...(role ? { role } : {}),
    ...(role === 'assistant' && messageId ? { assistantMessageId: messageId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(runId ? { runId } : {})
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

export function ProjectContentSearchResults({
  query,
  scopeLabel,
  ready,
  state,
  tasksById,
  onOpenTask
}: {
  query: string
  scopeLabel: string
  ready: boolean
  state: ConversationSearchState
  tasksById: ReadonlyMap<string, SessionTask>
  onOpenTask: (id: string, reveal?: MessageRevealTarget) => void
}): JSX.Element {
  const scanned = state.progress?.scannedSessions ?? state.progress?.scanned ?? 0
  const total = state.progress?.totalSessions ?? state.progress?.total ?? 0
  const progressPercent = total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 0
  const showScanningEmpty = state.status === 'scanning' && state.hits.length === 0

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
          {state.hits.length > 0 && <><span>·</span><span>命中 {state.hits.length} 个会话</span></>}
          {total > 0 && <><span>·</span><span>已扫描 {scanned}/{total}</span></>}
        </p>
      </div>
      {state.status === 'scanning' && <button type="button" className="btn btn--ghost" onClick={state.cancel}>
        停止扫描
      </button>}
    </header>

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
      <strong>搜索失败</strong>
      <p>{state.error}</p>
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

    {state.status === 'done' && state.hits.length === 0 && <div className="work-content-search__empty" role="status">
      <Icon name="search" size={28} />
      <strong>未找到匹配的对话内容</strong>
      <p>在「{scopeLabel}」中没有找到包含“{query}”的历史消息，试试其他关键词或切换项目范围。</p>
    </div>}

    {state.hits.length > 0 && <div className="work-content-search__scroll">
      <ul className="work-content-search__list">
        {state.hits.map((hit, hitIndex) => {
          const task = tasksById.get(hit.sessionId)
          const title = task?.title || hit.sessionTitle || hit.sessionId
          const matchCount = hit.totalMatches ?? hit.snippets.length
          const badge = completenessLabel(hit.completeness)
          const firstSnippet = hit.snippets[0]
          const updatedAt = task?.updatedAt ?? hit.timestamp ?? firstSnippet?.createdAt
          return <li key={`${hit.sessionId}:${hitIndex}`} className="work-content-search__group">
            <button type="button" className="work-content-search__group-header"
              onClick={() => onOpenTask(hit.sessionId, buildRevealTarget(hit, firstSnippet))}>
              <Icon name="chat" size={15} />
              <span className="work-content-search__group-title">{title}</span>
              {badge && <span className="work-content-search__badge">{badge}</span>}
              <span className="work-content-search__count">{matchCount} 处{hit.moreHitsInSession ? '+' : ''}</span>
              {updatedAt ? <time dateTime={new Date(updatedAt).toISOString()}>{dateFormatter.format(updatedAt)}</time> : null}
            </button>
            <ul className="work-content-search__snippets">
              {hit.snippets.map((snippet, snippetIndex) => {
                const role = snippet.role ?? hit.role ?? 'assistant'
                return <li key={`${snippet.messageId ?? snippetIndex}`}>
                  <button type="button" className="work-content-search__snippet"
                    onClick={() => onOpenTask(hit.sessionId, buildRevealTarget(hit, snippet))}>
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
      </ul>
      {state.hasMore && <button type="button" className="work-project-detail__more"
        disabled={state.status === 'scanning'} onClick={state.loadMore}>
        {state.status === 'scanning' ? '正在继续扫描…' : '继续扫描更多会话'}
      </button>}
    </div>}
  </section>
}
