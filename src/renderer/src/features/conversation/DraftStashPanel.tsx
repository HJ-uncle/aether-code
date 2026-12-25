import { useEffect, useState, type JSX } from 'react'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { IconButton } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { toast } from '@renderer/core/toast'
import { getSessionDraft } from '../sessions/state'
import type { SessionController } from '../sessions/session-presentation'
import {
  addStashedDraft,
  clearStashedDrafts,
  hasStashableDraftContent,
  insertStashedDraftAt,
  removeStashedDraft,
  stashedDraftPreview,
  useDraftStash,
  type StashedDraftEntry
} from './shared/draft-stash'
import './draft-stash-panel.css'

function formatDraftTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function DraftStashPanel({
  controller,
  canEnqueue,
  inline = false
}: {
  controller: SessionController
  /** True when the session can accept entries into the next-turn queue. */
  canEnqueue: boolean
  inline?: boolean
}): JSX.Element | null {
  const source = controller.draftSource
  const taskId = controller.activeTask?.id ?? null
  const scopeKey = `${source}:${taskId ?? 'home'}`
  const entries = useDraftStash(source, taskId)
  const [expanded, setExpanded] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    setExpanded(false)
    setBusyId(null)
  }, [scopeKey])

  if (!entries.length) return null

  const currentDraft = getSessionDraft(source, taskId)
  const hasComposerContent = hasStashableDraftContent({
    text: currentDraft.text,
    mentions: currentDraft.mentions,
    attachments: controller.attachments,
    imageEditBase: currentDraft.imageEditBase,
    mediaTurnDraft: currentDraft.mediaTurnDraft
  })

  const restoreEntry = (entry: StashedDraftEntry): void => {
    if (busyId) return
    if (controller.uploading) {
      toast.info('附件正在上传，完成后再放回草稿。')
      return
    }
    const latestDraft = getSessionDraft(source, taskId)
    const latestAttachments = [...controller.attachments]
    const shouldSwap = hasStashableDraftContent({
      text: latestDraft.text,
      mentions: latestDraft.mentions,
      attachments: latestAttachments,
      imageEditBase: latestDraft.imageEditBase,
      mediaTurnDraft: latestDraft.mediaTurnDraft
    })
    const removed = removeStashedDraft(source, taskId, entry.id)
    if (!removed) return
    let swapped: StashedDraftEntry | null = null
    if (shouldSwap) {
      swapped = addStashedDraft(source, taskId, {
        text: latestDraft.text,
        mentions: latestDraft.mentions,
        attachments: latestAttachments,
        imageEditBase: latestDraft.imageEditBase,
        mediaTurnDraft: latestDraft.mediaTurnDraft,
        source: 'composer'
      })
    }
    const ok = controller.replaceComposerDraft({
      text: entry.text,
      mentions: [...entry.mentions],
      attachments: entry.attachments,
      imageEditBase: entry.imageEditBase,
      mediaTurnDraft: entry.mediaTurnDraft
    })
    if (!ok) {
      if (swapped) removeStashedDraft(source, taskId, swapped.id)
      insertStashedDraftAt(source, taskId, removed.index, removed.entry)
      toast.info('当前会话暂不可编辑，草稿已保留。')
      return
    }
    if (entries.length <= 1) setExpanded(false)
    toast.info(shouldSwap ? '已放回，原输入已暂存为草稿' : '已放回输入框')
  }

  const enqueueEntry = async (entry: StashedDraftEntry): Promise<void> => {
    if (busyId || !canEnqueue) return
    if (!controller.ready || !controller.historyReady || controller.nextTurnQueue.saving || !controller.nextTurnQueue.ready || controller.restartPending) {
      toast.info('队列暂未就绪，请稍候再试。')
      return
    }
    setBusyId(entry.id)
    try {
      await controller.enqueueStashedDraft({
        text: entry.text,
        mentions: entry.mentions,
        attachments: entry.attachments,
        imageEditBase: entry.imageEditBase,
        mediaTurnDraft: entry.mediaTurnDraft
      })
      removeStashedDraft(source, taskId, entry.id)
      if (entries.length <= 2) setExpanded(false)
      toast.success('草稿已排入下一轮队列')
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '未能排入下一轮队列，草稿已保留。')
    } finally {
      setBusyId(null)
    }
  }

  const deleteEntry = (entry: StashedDraftEntry): void => {
    if (busyId) return
    const removed = removeStashedDraft(source, taskId, entry.id)
    if (!removed) return
    if (entries.length <= 2) setExpanded(false)
    toast.info('已删除暂存草稿', {
      durationMs: 5000,
      action: {
        label: '撤销',
        onClick: () => {
          insertStashedDraftAt(source, taskId, removed.index, removed.entry)
        }
      }
    })
  }

  const clearAll = async (): Promise<void> => {
    if (busyId || !entries.length) return
    const confirmed = await confirmDialog({
      title: '清空暂存草稿',
      body: `确定清空全部 ${entries.length} 条暂存草稿？`,
      confirmText: '清空草稿',
      danger: true
    })
    if (!confirmed) return
    const removed = clearStashedDrafts(source, taskId)
    if (!removed.length) return
    setExpanded(false)
    toast.info(`已清空 ${removed.length} 条草稿`, {
      durationMs: 5000,
      action: {
        label: '撤销',
        onClick: () => {
          for (let i = removed.length - 1; i >= 0; i -= 1) {
            insertStashedDraftAt(source, taskId, 0, removed[i]!)
          }
        }
      }
    })
  }

  const first = entries[0]!
  const isSingle = entries.length === 1
  const firstPreview = stashedDraftPreview(first)
  const rootClass = `work-draft-stash${inline ? ' work-draft-stash--inline' : ''}`

  if (isSingle) {
    return (
      <section className={rootClass} aria-label="暂存草稿">
        <div className="work-draft-stash__header">
          <div className="work-draft-stash__summary">
            <span className="work-draft-stash__icon"><Icon name="archive" size={14} /></span>
            <strong>草稿</strong>
            <span className="work-draft-stash__preview" title={firstPreview}>{firstPreview}</span>
            {first.attachments.length > 0 ? <span className="work-draft-stash__badge">{first.attachments.length} 附件</span> : null}
            {first.fromQueueSnapshot ? <span className="work-draft-stash__badge" title="由队列移回；再次发送将按当前模型与设置">来自队列</span> : null}
          </div>
          <div className="work-draft-stash__actions">
            <button
              type="button"
              className="btn btn--sm work-draft-stash__restore"
              disabled={Boolean(busyId)}
              onClick={() => restoreEntry(first)}
            >
              {hasComposerContent ? '互换放回' : '放回'}
            </button>
            {canEnqueue ? (
              <button
                type="button"
                className="btn btn--sm work-draft-stash__enqueue"
                disabled={Boolean(busyId) || controller.nextTurnQueue.saving || !controller.ready}
                onClick={() => { void enqueueEntry(first) }}
              >
                {busyId === first.id ? '入队中…' : '排入队列'}
              </button>
            ) : null}
            <IconButton icon="trash" label="删除暂存草稿" disabled={Boolean(busyId)} onClick={() => deleteEntry(first)} />
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className={rootClass} aria-label="暂存草稿列表">
      <div className="work-draft-stash__header">
        <button
          type="button"
          className="work-draft-stash__summary"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
          <span className="work-draft-stash__icon"><Icon name="archive" size={14} /></span>
          <strong>草稿 {entries.length} 条</strong>
          <span className="work-draft-stash__preview" title={firstPreview}>{firstPreview}</span>
        </button>
        <div className="work-draft-stash__actions">
          <button
            type="button"
            className="btn btn--sm work-draft-stash__restore"
            disabled={Boolean(busyId)}
            onClick={() => setExpanded(prev => !prev)}
          >
            {expanded ? '收起' : '查看全部'}
          </button>
        </div>
      </div>
      <MotionPresence show={expanded}>
        <div className="work-draft-stash__details" tabIndex={0} aria-label="草稿条目与操作">
          <ol className="work-draft-stash__list">
            {entries.map(entry => {
              const preview = stashedDraftPreview(entry)
              return (
                <li key={entry.id} className="work-draft-stash__item">
                  <div className="work-draft-stash__row">
                    <div className="work-draft-stash__body">
                      <p className="work-draft-stash__text" title={preview}>{preview}</p>
                      <div className="work-draft-stash__meta">
                        <span>{formatDraftTime(entry.createdAt)}</span>
                        {entry.attachments.length > 0 ? <span>· {entry.attachments.length} 个附件</span> : null}
                        {entry.fromQueueSnapshot ? <span className="work-draft-stash__source" title="由队列移回；再次发送将按当前模型与设置">来自队列</span> : null}
                      </div>
                    </div>
                    <div className="work-draft-stash__actions">
                      <button
                        type="button"
                        className="btn btn--sm work-draft-stash__restore"
                        disabled={Boolean(busyId)}
                        onClick={() => restoreEntry(entry)}
                      >
                        {hasComposerContent ? '互换' : '放回'}
                      </button>
                      {canEnqueue ? (
                        <button
                          type="button"
                          className="btn btn--sm work-draft-stash__enqueue"
                          disabled={Boolean(busyId) || controller.nextTurnQueue.saving || !controller.ready}
                          onClick={() => { void enqueueEntry(entry) }}
                        >
                          {busyId === entry.id ? '入队中…' : '排入队列'}
                        </button>
                      ) : null}
                      <IconButton icon="trash" label="删除暂存草稿" disabled={Boolean(busyId)} onClick={() => deleteEntry(entry)} />
                    </div>
                  </div>
                </li>
              )
            })}
          </ol>
          <div className="work-draft-stash__footer">
            <span>放回时若输入框已有内容，会自动互换不覆盖</span>
            <button type="button" className="btn btn--sm" disabled={Boolean(busyId)} onClick={() => { void clearAll() }}>清空草稿</button>
          </div>
        </div>
      </MotionPresence>
    </section>
  )
}
