import { useEffect, useState, type JSX } from 'react'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import type { SessionTask } from './state'
import type { MessageRevealTarget, SessionForkIndex } from './conversation-fork'
import { TaskMenu } from './TaskMenu'
import { useSessionTaskActions, type SessionTaskActionController } from './useSessionTaskActions'

/** Task actions are deliberately plain buttons so keyboard users get the same
 * operations as pointer users and a future task list can reuse the controller. */
export function TaskActions({
  task,
  controller,
  compact = false,
  showStop = true,
  onFindInConversation,
  onSelectConversation,
  conversationSelected = false,
  conversationDisabled = false,
  forkIndex,
  onOpenTask,
  titleTrigger
}: {
  task: SessionTask
  controller: SessionTaskActionController
  compact?: boolean
  showStop?: boolean
  /** Opens the lightweight in-conversation find bar from the overflow menu. */
  onFindInConversation?: () => void
  /** Opens the task's message selection mode from the overflow menu. */
  onSelectConversation?: () => void
  conversationSelected?: boolean
  conversationDisabled?: boolean
  forkIndex?: SessionForkIndex
  onOpenTask?: (id: string, reveal?: MessageRevealTarget) => void
  /** Renders the compact overflow menu directly on the task title with a dropdown chevron. */
  titleTrigger?: { title: string; tooltip?: string }
}): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const startRename = (): void => {
    setTitle(task.title)
    setEditing(true)
  }
  const extraItems = [
    ...(onFindInConversation
      ? [{
          id: 'find-in-conversation',
          label: '在会话中查找',
          hint: navigator.platform.toLowerCase().includes('mac') ? '⌘F' : 'Ctrl+F',
          separatorBefore: true,
          onSelect: onFindInConversation,
          disabled: conversationDisabled
        }]
      : []),
    ...(onSelectConversation
      ? [{
          id: 'select-conversation',
          label: conversationSelected ? '退出选择对话' : '复制/导出对话',
          separatorBefore: !onFindInConversation,
          onSelect: onSelectConversation,
          disabled: conversationDisabled
        }]
      : [])
  ]
  const actions = useSessionTaskActions(task, controller, {
    showStop,
    onRename: startRename,
    forkIndex,
    onOpenTask,
    extraItems
  })
  useEffect(() => {
    setEditing(false)
  }, [task.id])
  const active = task.status === 'running' || task.status === 'waiting'
  const runAction = (action: () => Promise<unknown>): void => {
    if (busy) return
    setBusy(true)
    void action().catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error))
    }).finally(() => setBusy(false))
  }
  const commit = (): void => {
    try {
      controller.renameTask(task.id, title)
      setEditing(false)
    } catch {
      setTitle(task.title)
    }
  }
  const isTitleMenu = Boolean(compact && titleTrigger)
  return (
    <div className={`work-task-actions${isTitleMenu ? ' work-task-actions--title' : ''}`} role="group" aria-label={`${task.title} 操作`}>
      {editing ? (
        <input className={`ui-input ui-input--compact${isTitleMenu ? ' work-task-heading__rename-input' : ''}`}
          aria-label="任务名称"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit()
            if (event.key === 'Escape') setEditing(false)
          }}
          onBlur={commit}
          autoFocus
        />
      ) : !compact ? (
        <button type="button" onClick={startRename} aria-label="重命名任务">
          重命名
        </button>
      ) : null}
      {compact ? (
        isTitleMenu && editing ? null : (
          <TaskMenu
            key={task.id}
            label="任务更多操作"
            disabled={busy || actions.busy !== null}
            items={actions.items}
            className={isTitleMenu ? 'work-task-heading__menu' : undefined}
            triggerClassName={isTitleMenu ? 'work-task-heading__title-trigger' : undefined}
            triggerTitle={isTitleMenu ? titleTrigger?.tooltip : undefined}
            triggerContent={isTitleMenu && titleTrigger ? (
              <>
                <h1>{titleTrigger.title}</h1>
                <Icon name="chevron-down" size={14} className="work-task-heading__title-chevron" />
              </>
            ) : undefined}
          />
        )
      ) : <>
      <button type="button" disabled={busy || !controller.ready} onClick={() => runAction(() => controller.addConversationReference(task.id))}>添加到对话</button>
      {active && showStop ? (
        <button type="button" disabled={busy} onClick={() => runAction(() => controller.stopTask(task.id))} aria-label="停止任务">
          停止
        </button>
      ) : null}
      <button type="button" onClick={() => controller.archiveTask(task.id, !task.archived)}>
        {task.archived ? '恢复' : '归档'}
      </button>
      <button type="button" disabled={busy} onClick={() => runAction(() => controller.exportTask(task.id))}>导出</button>
      <button type="button" disabled={busy} onClick={() => runAction(() => controller.deleteTask(task.id))}>删除</button>
      </>}
      {actions.dialogs}
    </div>
  )
}

