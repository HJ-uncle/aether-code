import { useEffect, useRef, type HTMLAttributes, type JSX, type KeyboardEvent } from 'react'
import {
  resolveConversationSearchCaseSensitive,
  type ConversationSearchCaseMode,
  type ConversationSearchMatchMode
} from '@renderer/core/engine/conversation-search-contract'
import { Icon } from '@renderer/ui/icons'
import './conversation-find.css'

export interface ConversationFindBarProps extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange'> {
  query: string
  matchMode: ConversationSearchMatchMode
  caseMode: ConversationSearchCaseMode
  currentIndex: number
  totalCount: number
  truncated?: boolean
  scanningRemote?: boolean
  error?: string | null
  focusRevision: number
  onQueryChange: (value: string) => void
  onCompositionChange: (composing: boolean) => void
  onToggleCaseSensitive: () => void
  onToggleRegex: () => void
  onPrev: () => void
  onNext: () => void
  onClose: () => void
}

export function ConversationFindBar({
  query,
  matchMode,
  caseMode,
  currentIndex,
  totalCount,
  truncated = false,
  scanningRemote = false,
  error = null,
  focusRevision,
  onQueryChange,
  onCompositionChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onPrev,
  onNext,
  onClose,
  className,
  ...rest
}: ConversationFindBarProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [focusRevision])

  const trimmed = query.trim()
  const caseSensitive = caseMode === 'sensitive'
  const regexEnabled = matchMode === 'regex'
  const effectiveCaseSensitive = resolveConversationSearchCaseSensitive(trimmed, matchMode, caseMode)
  const caseTitle = caseSensitive
    ? '区分大小写（已开启）'
    : effectiveCaseSensitive
      ? '区分大小写（智能大小写：含大写字母，当前区分）'
      : '区分大小写（未开启时自动采用智能大小写）'

  const hasMatches = totalCount > 0 && !error
  const countLabel = !trimmed
    ? ''
    : error
      ? '无效'
      : totalCount > 0
        ? `${currentIndex + 1}/${totalCount}${truncated ? '+' : ''}${scanningRemote ? '…' : ''}`
        : scanningRemote
          ? '检索中…'
          : '0/0'

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (composingRef.current || event.nativeEvent.isComposing) return
    if (event.key === 'Enter' || event.key === 'F3') {
      event.preventDefault()
      event.stopPropagation()
      if (!hasMatches) return
      if (event.shiftKey) onPrev()
      else onNext()
    }
  }

  return (
    <div
      {...rest}
      className={['work-conversation-find', className].filter(Boolean).join(' ')}
      role="search"
      aria-label="在会话中查找"
      data-find-ignore="true"
    >
      <div className={`work-conversation-find__bar${error ? ' is-invalid' : ''}`}>
        <Icon name="search" size={14} className="work-conversation-find__icon" />
        <input
          ref={inputRef}
          type="search"
          className="work-conversation-find__input"
          value={query}
          placeholder="在当前会话查找…"
          aria-label="在当前会话查找"
          aria-invalid={Boolean(error)}
          spellCheck={false}
          onChange={event => onQueryChange(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true
            onCompositionChange(true)
          }}
          onCompositionEnd={() => {
            composingRef.current = false
            onCompositionChange(false)
          }}
          onKeyDown={handleKeyDown}
        />
        <div className="work-conversation-find__toggles" role="group" aria-label="匹配选项">
          <button
            type="button"
            className="work-conversation-find__toggle"
            aria-label="区分大小写"
            aria-pressed={caseSensitive}
            title={caseTitle}
            onClick={onToggleCaseSensitive}
          >
            Aa
          </button>
          <button
            type="button"
            className="work-conversation-find__toggle"
            aria-label="使用正则表达式"
            aria-pressed={regexEnabled}
            title={regexEnabled ? '使用正则表达式（已开启）' : '使用正则表达式'}
            onClick={onToggleRegex}
          >
            .*
          </button>
        </div>
        {countLabel ? (
          <span
            className={`work-conversation-find__count${!hasMatches && !scanningRemote ? ' is-empty' : ''}`}
            role="status"
            aria-live="polite"
          >
            {countLabel}
          </span>
        ) : null}
        <span className="work-conversation-find__sep" aria-hidden="true" />
        <button
          type="button"
          className="work-conversation-find__nav"
          aria-label="上一处匹配"
          title="上一处（Shift+Enter）"
          disabled={!hasMatches}
          onClick={onPrev}
        >
          <Icon name="chevron-up" size={14} />
        </button>
        <button
          type="button"
          className="work-conversation-find__nav"
          aria-label="下一处匹配"
          title="下一处（Enter）"
          disabled={!hasMatches}
          onClick={onNext}
        >
          <Icon name="chevron-down" size={14} />
        </button>
        <button
          type="button"
          className="work-conversation-find__close"
          aria-label="关闭查找"
          title="关闭（Esc）"
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      {error ? (
        <div className="work-conversation-find__error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  )
}
