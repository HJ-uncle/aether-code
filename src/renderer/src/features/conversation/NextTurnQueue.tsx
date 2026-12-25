import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { IconButton } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { useDismissedValue } from '@renderer/ui/InlineNotice'
import { presentClientIssue } from '@renderer/core/errors/client-issue'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { mergePendingEntries } from '@shared/next-turn-merge'
import { sameQueueScope } from '@shared/next-turn-queue-state'
import { ComposerInput } from './shared/InputComposer'
import type { MentionInputHandle } from './shared/MentionInput'
import type { Mention } from './shared/mention-context'
import type { NextTurnQueueEntry } from '@shared/next-turn-queue'
import { queuedChatAttachments, queuedDraft, queuedDraftPreview, queuedRootFollowupLimitation, visibleQueueEntries, type NextTurnQueue } from './next-turn-queue'
import { rootFollowupMessage } from './shared/root-followup'
import type { useRootFollowup } from './shared/RootFollowup'
import { addStashedDraft, removeStashedDraft } from './shared/draft-stash'
import './next-turn-queue.css'

export function NextTurnQueuePanel({ queue, scopeKey, draftSource, rootFollowup }: { queue: NextTurnQueue; scopeKey: string; draftSource?: string; rootFollowup: ReturnType<typeof useRootFollowup> & { active: boolean } & Parameters<typeof queuedRootFollowupLimitation>[1] }): JSX.Element | null {
  const [expanded, setExpanded] = useState(false), [editing, setEditing] = useState<string | null>(null), [confirmingRemove, setConfirmingRemove] = useState<string | null>(null), [text, setText] = useState(''), [mentions, setMentions] = useState<Mention[]>([])
  const [error, setError] = useState<ReturnType<typeof presentClientIssue> | null>(null)
  const editor = useRef<MentionInputHandle>(null), errorRef = useRef<HTMLDivElement>(null), editTrigger = useRef<HTMLButtonElement | null>(null), confirmRemoveRef = useRef<HTMLButtonElement | null>(null)
  const queueErrorNotice = useDismissedValue(queue.error || null, scopeKey)
  const mutationIssue = (cause: unknown, message?: string) => {
    const issue = presentClientIssue(cause, { operation: 'session-queue', intent: 'mutation', hasContent: Boolean(queue.state?.entries.length) })
    return message ? { ...issue, message } : issue
  }
  const visibleError = error ?? (queueErrorNotice.value ? presentClientIssue(queueErrorNotice.value, {
    operation: 'session-queue', intent: queue.ready ? 'mutation' : 'background-read', hasContent: Boolean(queue.state?.entries.length)
  }) : null)
  const modeName = useId()
  const sendMode = queue.state?.sendMode ?? 'merge'
  const { entries, pending, canMerge } = useMemo(() => {
    const entries = visibleQueueEntries(queue.state)
    const pending = entries.filter(entry => entry.phase === 'pending')
    const canMerge = sendMode === 'merge' && pending.length > 1 && Boolean(mergePendingEntries(pending))
    return { entries, pending, canMerge }
  }, [queue.state, sendMode])
  const paused = Boolean(queue.state?.paused || queue.state?.recoveryBarrier)
  const rawPauseReason = queue.state?.pauseReason?.trim() || ''
  const pauseReason = rawPauseReason === 'Admission response is not an object'
    ? '接纳回执格式异常，已自动暂停发送'
    : rawPauseReason === 'Unconfirmed admission requires reconciliation'
      ? '上一条消息的接纳结果待核对'
      : rawPauseReason
  const autoPausedAfterInterrupt = Boolean(
    paused &&
    !queue.state?.recoveryBarrier &&
    rawPauseReason &&
    rawPauseReason !== '用户暂停待发队列'
  )
  const current = entries.find(entry => entry.id === editing)
  const source = getEngineSource()
  const confirmationScope = useRef<{ current: boolean } | null>(null)
  const autoExpandedEntryId = useRef<string | null>(null)
  const latestQueue = useRef(queue), latestRootFollowup = useRef(rootFollowup)
  latestQueue.current = queue
  latestRootFollowup.current = rootFollowup
  useLayoutEffect(() => {
    const scope = { current: true }
    confirmationScope.current = scope
    return () => { scope.current = false }
  }, [scopeKey, source])
  useEffect(() => { setEditing(null); setConfirmingRemove(null); setError(null); setExpanded(false); autoExpandedEntryId.current = null }, [scopeKey])
  useEffect(() => {
    const reconcile = queue.reconcileState
    if (reconcile?.status === 'exhausted' && autoExpandedEntryId.current !== reconcile.entryId) {
      autoExpandedEntryId.current = reconcile.entryId
      setExpanded(true)
    } else if (!reconcile) {
      autoExpandedEntryId.current = null
    }
  }, [queue.reconcileState])
  useEffect(() => { if (current && current.phase === 'pending') editor.current?.focus() }, [editing])
  useEffect(() => {
    if (!confirmingRemove) return
    const frameId = requestAnimationFrame(() => confirmRemoveRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frameId)
  }, [confirmingRemove])
  const run = async (operation: () => Promise<unknown>) => { try { setError(null); await operation() } catch (cause) {
    setError(mutationIssue(cause)); requestAnimationFrame(() => errorRef.current?.focus())
  } }
  const closeEditor = () => {
    const trigger = editTrigger.current
    setEditing(null)
    requestAnimationFrame(() => {
      if (!trigger?.isConnected) return
      // Removing a focused editor must not leave keyboard users on the document body.
      trigger.focus({ preventScroll: true })
      const details = trigger.closest<HTMLElement>('.work-next-turn__details'), row = trigger.closest<HTMLElement>('.work-next-turn__row')
      if (!details || !row) return
      const viewport = details.getBoundingClientRect(), bounds = row.getBoundingClientRect()
      // Leave a CSS pixel of breathing room because fractional DPR rounds scroll offsets.
      if (bounds.top < viewport.top + 1) details.scrollTop = Math.max(0, Math.floor(details.scrollTop + bounds.top - viewport.top - 1))
      else if (bounds.bottom > viewport.bottom - 1) details.scrollTop = Math.ceil(details.scrollTop + bounds.bottom - viewport.bottom + 1)
    })
  }
  const save = () => { if (!current || current.phase !== 'pending') return
    void run(async () => { await queue.editDraft(current.id, current.revision, queuedDraft(text, mentions, current.envelope.draft.revision + 1)); closeEditor() }) }
  const moveToDraft = (entry: NextTurnQueueEntry & { phase: 'pending' }) => {
    if (entry.envelope.recovery || queue.saving || rootFollowup.busy) return
    const taskId = queue.state?.scope.taskId
    if (!taskId) return
    const storageSource = draftSource ?? getEngineStorageKey()
    void run(async () => {
      // Save draft first; roll it back if removing the queue entry fails (e.g. dispatch started).
      const saved = addStashedDraft(storageSource, taskId, {
        text: entry.envelope.draft.text,
        mentions: entry.envelope.draft.mentions.map(item => ({ ...item })),
        attachments: queuedChatAttachments(entry),
        ...(entry.envelope.imageEditBase !== undefined ? { imageEditBase: entry.envelope.imageEditBase } : {}),
        source: 'queue',
        fromQueueSnapshot: true
      })
      if (!saved) {
        setError(mutationIssue(null, '这条待发消息内容为空，未能移回草稿。'))
        return
      }
      try {
        await queue.mutate({ kind: 'remove', id: entry.id, entryRevision: entry.revision, at: Date.now() })
      } catch (cause) {
        removeStashedDraft(storageSource, taskId, saved.id)
        const issue = mutationIssue(cause)
        setError({ ...issue, message: `未能移回草稿，消息可能已开始发送。${issue.message}` })
        requestAnimationFrame(() => errorRef.current?.focus())
        return
      }
      toast.info('已移回草稿（再次发送将按当前模型与设置）')
    })
  }
  const followup = (entry: NextTurnQueueEntry & { phase: 'pending' }) => {
    const limitation = queuedRootFollowupLimitation(entry, rootFollowup)
    if (limitation || queue.saving || rootFollowup.busy || !rootFollowup.active) return
    void run(async () => {
      // The queue row's cards are rebuilt from the receipt, so the controller body
      // must be derived from the same envelope rather than a parallel cache.
      const chatAttachments = queuedChatAttachments(entry)
      const message = rootFollowupMessage(entry.envelope.draft.text, entry.envelope.draft.mentions, chatAttachments, false, rootFollowup.attachmentsSupported)
      const scope = confirmationScope.current, queueScope = queue.state?.scope
      const result = await rootFollowup.submit(message, chatAttachments)
      if (result.outcome !== 'queued') {
        const issue = mutationIssue(result.error)
        setError({ ...issue, message: `未能立即补充到当前任务，待发消息已保留。${issue.message}` })
        requestAnimationFrame(() => errorRef.current?.focus())
        return
      }
      if (!scope?.current || source !== getEngineSource() || !queueScope ||
        !latestQueue.current.state || !sameQueueScope(queueScope, latestQueue.current.state.scope)) return
      const latest = latestQueue.current.state.entries.find(item => item.id === entry.id)
      if (!latest || latest.phase !== 'pending' || latest.revision !== entry.revision) return
      try {
        await latestQueue.current.mutate({ kind: 'remove', id: entry.id, entryRevision: entry.revision, at: Date.now() })
      } catch (cause) {
        // 已接纳，仅清理队列失败；不能提示重发。
        setError(mutationIssue(cause, '补充已被当前任务接纳，但待发消息未能移除，请不要重复发送。'))
        requestAnimationFrame(() => errorRef.current?.focus())
      }
    })
  }
  const clearPending = async (): Promise<void> => {
    if (queue.saving || rootFollowup.busy || !queue.state || !pending.length) return
    const scope = confirmationScope.current, state = queue.state
    const currentScope = (): boolean => Boolean(scope?.current && source === getEngineSource() &&
      latestQueue.current.state && sameQueueScope(state.scope, latestQueue.current.state.scope))
    if (!await confirmDialog({ title: '清空待发消息', body: `取消 ${pending.length} 条待发消息？正在执行的任务会继续。`, confirmText: '清空待发', danger: true }) || !currentScope()) return
    setError(null)
    try {
      // Keep the confirmed queue revision. Its existing CAS rejects any new
      // messages or edits that arrived while the confirmation was open.
      await queue.mutate({ kind: 'clear-pending', at: Date.now() })
    } catch (cause) {
      if (!currentScope()) return
      setError(mutationIssue(cause))
      requestAnimationFrame(() => { if (currentScope()) errorRef.current?.focus() })
    }
  }
  const discardUnknown = async (entry: Pick<NextTurnQueueEntry, 'id' | 'revision'>): Promise<void> => {
    if (queue.saving || rootFollowup.busy || !queue.state) return
    const scope = confirmationScope.current, state = queue.state
    const currentScope = (): boolean => Boolean(scope?.current && source === getEngineSource() &&
      latestQueue.current.state && sameQueueScope(state.scope, latestQueue.current.state.scope))
    if (!await confirmDialog({ title: '放弃待核对消息', body: '核对未确认这条消息是否已被引擎接纳。确认从队列移除后，可恢复发送新消息。', confirmText: '放弃并移除', danger: true }) || !currentScope()) return
    setError(null)
    try {
      await queue.mutate({ kind: 'discard-unknown', id: entry.id, entryRevision: entry.revision, at: Date.now() })
    } catch (cause) {
      if (!currentScope()) return
      setError(mutationIssue(cause))
      requestAnimationFrame(() => { if (currentScope()) errorRef.current?.focus() })
    }
  }
  // Recovery feedback belongs beside its failed turn, not in a second queue card.
  // Empty queues stay hidden when only background reading fails.
  if (!entries.length && (!visibleError || (!error && !queue.ready) || queue.state?.entries.some(entry => entry.envelope.recovery))) return null
  const unknownEntry = entries.find(entry => entry.phase === 'admission-unknown')
  const unknown = Boolean(unknownEntry) || entries.some(entry => entry.phase === 'dispatching')
  const showPausedNotice = !unknown && paused && pending.length > 0 && (autoPausedAfterInterrupt || Boolean(pauseReason))
  const modeBusy = queue.saving || rootFollowup.busy || unknown
  const summary = pending.length < 2 ? `${pending.length} 条待发`
    : canMerge ? `${pending.length} 条将合并发出`
      : sendMode === 'serial' ? `${pending.length} 条将逐条发出` : `${pending.length} 条不兼容，将逐条发出`
  const exhausted = queue.reconcileState?.status === 'exhausted'
  const checkingAttempts = queue.reconcileState?.status === 'checking' ? queue.reconcileState.attempts : 0
  const maxAttempts = queue.reconcileState?.maxAttempts ?? 3
  const noticeText = exhausted
    ? '多次核对仍未取得引擎接纳回执，队列已暂停。请尝试「核对并重试」，或放弃该消息以恢复发送。'
    : checkingAttempts > 0
      ? `正在自动核对接纳结果（第 ${Math.min(checkingAttempts, maxAttempts)}/${maxAttempts} 次），剩余消息保留。`
      : '正在核对接纳结果，剩余消息保留。重试会先查准确回执。'
  const firstEntry = entries[0], firstPreview = firstEntry ? (firstEntry.envelope.recovery ? '继续任务（待核对）' : queuedDraftPreview(firstEntry.envelope.draft)) : ''
  return <section className="work-next-turn" aria-label="下一轮消息队列">
    <div className="work-next-turn__header">
      <button type="button" className="work-next-turn__summary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
        <strong>下一轮</strong><span aria-live="polite" aria-atomic="true">{summary}</span>
        <span className="work-next-turn__preview">{paused ? '已暂停' : firstPreview || '队列状态'}</span>
      </button>
      {pending.length ? <div className="work-next-turn__mode" role="radiogroup" aria-label="队列发送模式">
        {(['merge', 'serial'] as const).map(mode => <label key={mode}>
          <input type="radio" name={modeName} value={mode} checked={sendMode === mode} aria-disabled={modeBusy}
            onChange={() => {
              if (!modeBusy && mode !== sendMode) void run(() => queue.mutate({ kind: 'set-send-mode', mode }))
            }} />
          <span>{mode === 'merge' ? '合并' : '逐条'}</span>
        </label>)}
      </div> : null}
      {entries.length && !showPausedNotice ? <button type="button" className="btn btn--sm" title={unknown ? '请先处理待核对消息后再恢复待发' : undefined} disabled={queue.saving || rootFollowup.busy || unknown} onClick={() => void run(() => queue.mutate(paused ? { kind: 'resume' } : { kind: 'pause', reason: '用户暂停待发队列' }))}>{paused ? '恢复待发' : '暂停待发'}</button> : null}
    </div>
    {visibleError ? <div ref={errorRef} tabIndex={-1} className="work-next-turn__error">
      <IssueNotice issue={visibleError} compact busy={queue.saving || rootFollowup.busy}
        action={!error && !queue.ready ? { label: '重新读取队列', onClick: queue.refresh } : undefined}
        onDismiss={() => { if (error) setError(null); if (queue.error) queueErrorNotice.dismiss() }} />
    </div> : null}
    {unknown ? <div className={`work-next-turn__notice${exhausted ? ' work-next-turn__notice--exhausted' : ''}`}><span>{noticeText}</span>
      <div className="work-next-turn__notice-actions"><button type="button" className="btn btn--sm" disabled={queue.saving || rootFollowup.busy} onClick={() => void run(() => queue.reconcile(true))}>核对并重试</button>{exhausted && unknownEntry ? <button type="button" className="btn btn--sm btn--danger" disabled={queue.saving || rootFollowup.busy} onClick={() => void discardUnknown(unknownEntry)}>放弃并移除</button> : null}</div></div> : null}
    {showPausedNotice ? (
      <div
        className={`work-next-turn__notice work-next-turn__notice--paused${autoPausedAfterInterrupt ? ' work-next-turn__notice--interrupted' : ''}`}
        role="status"
      >
        <span title={rawPauseReason !== pauseReason ? rawPauseReason : undefined}>{pauseReason}（剩余 {pending.length} 条待发已保留，不会自动继续发送）</span>
        <div className="work-next-turn__notice-actions">
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={queue.saving || rootFollowup.busy}
            onClick={() => void run(() => queue.mutate({ kind: 'resume' }))}
          >
            继续待发
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={queue.saving || rootFollowup.busy}
            onClick={() => void clearPending()}
          >
            清空待发
          </button>
        </div>
      </div>
    ) : null}
    <MotionPresence show={expanded}><div className="work-next-turn__details" tabIndex={0} aria-label="待发消息与队列操作">
      <ol className="work-next-turn__list">
        {entries.map(entry => { const index = pending.findIndex(item => item.id === entry.id), canEdit = entry.phase === 'pending', active = editing === entry.id
          const preview = entry === firstEntry ? firstPreview : queuedDraftPreview(entry.envelope.draft)
          const directMediaLabel = entry.envelope.directMedia ? entry.envelope.directMedia.slot === 'video' ? '直接生成视频' : entry.envelope.directMedia.slot === 'audioTts' ? '直接生成配音' : '直接生成音乐' : ''
          const followupLimitation = queuedRootFollowupLimitation(entry, rootFollowup)
          const followupDisabledReason = followupLimitation || (!rootFollowup.active ? '当前任务未在运行或正在等待处理，暂时不能立即补充。' : '')
          const base = entry.envelope.imageEditBase && entry.envelope.attachments.find(file => file.attachmentId === entry.envelope.imageEditBase?.attachmentId)
          return <li key={entry.id} className="work-next-turn__item">
            <div className="work-next-turn__row"><span className="work-next-turn__number">{canEdit ? index + 1 : '•'}</span><div className="work-next-turn__body">
              <p className="work-next-turn__text" title={preview}>{preview || '附件任务'}</p>
              <span className="work-next-turn__meta">{directMediaLabel ? `${directMediaLabel} · ` : ''}{entry.phase === 'pending' ? paused ? '已保存，恢复待发后继续' : '已保存，上一轮成功后发送' : '接纳结果待核对'}{entry.envelope.attachments.length ? ` · ${entry.envelope.attachments.length} 个附件` : ''}{base ? ` · 底图：${base.name}` : ''}</span>
            </div>
            {canEdit ? confirmingRemove === entry.id ? <div className="work-next-turn__actions work-next-turn__actions--confirm" role="group" aria-label="确认取消这条待发消息"
              onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); setConfirmingRemove(null) } }}>
              <button type="button" className="btn btn--sm" disabled={queue.saving || rootFollowup.busy} onClick={() => setConfirmingRemove(null)}>保留</button>
              <button ref={confirmRemoveRef} type="button" className="btn btn--danger btn--sm" aria-label="确认取消这条待发消息" disabled={queue.saving || rootFollowup.busy}
                onClick={() => { setConfirmingRemove(null); void run(() => queue.mutate({ kind: 'remove', id: entry.id, entryRevision: entry.revision, at: Date.now() })) }}>
                确认取消
              </button>
            </div> : <div className="work-next-turn__actions">
              <IconButton icon="chevron-up" label="上移待发消息" disabled={queue.saving || rootFollowup.busy || index === 0} onClick={() => void run(() => queue.mutate({ kind: 'move', id: entry.id, beforeId: pending[index - 1].id }))} />
              <IconButton icon="chevron-down" label="下移待发消息" disabled={queue.saving || rootFollowup.busy || index === pending.length - 1} onClick={() => void run(() => queue.mutate({ kind: 'move', id: entry.id, beforeId: pending[index + 2]?.id ?? null }))} />
              <IconButton icon="send" label="立即补充这条消息" title={rootFollowup.busy ? '正在补充当前任务…' : followupDisabledReason || '立即补充到当前任务，确认接纳后移出待发队列'}
                disabled={queue.saving || rootFollowup.busy || Boolean(followupDisabledReason)}
                onClick={() => { if (entry.phase === 'pending') followup(entry) }} />
              {!entry.envelope.recovery ? <IconButton icon="archive" label="移回草稿" title="移出待发队列并存为草稿（不会自动发送）"
                disabled={queue.saving || rootFollowup.busy}
                onClick={() => { if (entry.phase === 'pending') moveToDraft(entry) }} /> : null}
              <IconButton icon="pencil" label="编辑待发正文" disabled={queue.saving || rootFollowup.busy} onClick={event => { setConfirmingRemove(null); editTrigger.current = event.currentTarget; if (active) closeEditor(); else { setText(entry.envelope.draft.text); setMentions(entry.envelope.draft.mentions); setEditing(entry.id) } }} />
              <IconButton icon="trash" label="取消这条待发消息" disabled={queue.saving || rootFollowup.busy} onClick={() => { if (active) closeEditor(); setConfirmingRemove(entry.id) }} />
            </div> : entry.phase === 'admission-unknown' ? <div className="work-next-turn__actions">
              <IconButton icon="trash" label="放弃这条待核对消息" disabled={queue.saving || rootFollowup.busy} onClick={() => void discardUnknown(entry)} />
            </div> : null}</div>
            <MotionPresence show={active && canEdit}><div className="work-next-turn__editor" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); closeEditor() } }}>
              <ComposerInput ref={editor} value={text} mentions={mentions} ariaLabel="编辑待发消息正文" disabled={queue.saving || rootFollowup.busy} onChange={(value, refs) => {
                if (current?.envelope.directMedia && refs.length) { setError(mutationIssue(null, '直接媒体生成不能混用 @ 引用，请只编辑正文。')); return }
                setText(value); setMentions(refs)
              }} onSubmit={save} onPasteFiles={() => setError(mutationIssue(null, '文件请在主输入框添加；此处编辑正文，现有附件会保留'))} />
              <div className="work-next-turn__editor-actions"><button className="btn btn--sm" type="button" disabled={queue.saving || rootFollowup.busy} onClick={closeEditor}>取消</button><button className="btn btn--primary btn--sm" type="button" disabled={queue.saving || rootFollowup.busy || !text.trim()} onClick={save}>{queue.saving || rootFollowup.busy ? '保存中…' : '保存正文'}</button></div>
            </div></MotionPresence>
          </li> })}
      </ol>
      {pending.length ? <div className="work-next-turn__footer"><span>暂停只影响后续消息</span><button type="button" className="btn btn--sm" disabled={queue.saving || rootFollowup.busy} onClick={() => void clearPending()}>清空待发</button></div> : null}
    </div></MotionPresence>
  </section>
}
