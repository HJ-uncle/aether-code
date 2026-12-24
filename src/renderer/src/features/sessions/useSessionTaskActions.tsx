import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { Icon } from '@renderer/ui/icons'
import { toast } from '@renderer/core/toast'
import type { SessionTask, SessionTaskLabelColor } from './state'
import { SESSION_TASK_COLORS } from './sidebar-task'
import {
  getForkChildren,
  resolveForkParent,
  revealTargetForBranch,
  revealTargetForParent,
  type MessageRevealTarget,
  type SessionForkIndex
} from './conversation-fork'
import { sessionTaskCopyMenu } from '../conversation/conversation-reference'
import { useSessionOpenWithMenu } from '../workspace/useSessionOpenWithMenu'
import { requestSessionExportDialog } from './session-portability'
import './sidebar-task.css'

export interface SessionTaskActionController {
  ready: boolean
  renameTask: (id: string, title: string) => void
  archiveTask: (id: string, archived?: boolean) => void
  deleteTask: (id: string) => Promise<void>
  stopTask: (id: string) => Promise<void>
  exportTask: (id: string) => Promise<string>
  addConversationReference: (id: string) => Promise<void>
  setTaskPinned: (id: string, pinned: boolean) => void
  setTaskUnread?: (id: string, unread: boolean) => void
  setTaskLabelColor: (id: string, color: SessionTaskLabelColor | undefined) => void
}

type Action = 'stop' | 'export' | 'reference' | 'delete'

/** Every task surface uses the same operations against its own task, without
 * selecting that conversation just to open a menu. */
export function useSessionTaskActions(task: SessionTask, controller: SessionTaskActionController, options: {
  showStop?: boolean
  onRename?: () => void
  extraItems?: ContextMenuItem[]
  forkIndex?: SessionForkIndex
  onOpenTask?: (id: string, reveal?: MessageRevealTarget) => void
} = {}): { items: ContextMenuItem[]; dialogs: ReactNode; busy: Action | null } {
  const [renaming, setRenaming] = useState(false)
  const [busy, setBusy] = useState<Action | null>(null)
  const busyRef = useRef(false)
  const liveRef = useRef({ controller, onRename: options.onRename, onOpenTask: options.onOpenTask })
  liveRef.current = { controller, onRename: options.onRename, onOpenTask: options.onOpenTask }
  const openWithMenu = useSessionOpenWithMenu(task)
  const active = task.status === 'running' || task.status === 'waiting'
  const hasOpenTask = Boolean(options.onOpenTask)
  const showStop = options.showStop
  const extraItems = options.extraItems
  const forkIndex = options.forkIndex
  const ready = controller.ready
  const items = useMemo<ContextMenuItem[]>(() => {
    const perform = (kind: Action, operation: () => Promise<unknown>): void => {
      if (busyRef.current) return
      busyRef.current = true
      setBusy(kind)
      void operation().catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
        .finally(() => { busyRef.current = false; setBusy(null) })
    }
    const forkItems: ContextMenuItem[] = []
    if (forkIndex && hasOpenTask) {
      const parent = resolveForkParent(task, forkIndex)
      if (parent) {
        forkItems.push({
          id: 'open-fork-parent',
          label: parent.parentTask ? '前往原会话' : '原会话已删除',
          hint: parent.parentTitle,
          title: parent.parentTask
            ? `跳转至原会话「${parent.parentTitle}」对应的分支回复`
            : `原会话「${parent.parentTitle}」已被删除`,
          icon: <Icon name="source-branch" size={14} />,
          disabled: !parent.parentTask,
          separatorBefore: true,
          onSelect: () => {
            if (parent.parentTask) liveRef.current.onOpenTask?.(parent.parentTask.id, revealTargetForParent(parent.origin))
          }
        })
      }
      const children = getForkChildren(task.id, forkIndex)
      if (children.length === 1) {
        const child = children[0]
        forkItems.push({
          id: 'open-fork-child',
          label: '查看分支会话',
          hint: child.title,
          title: `跳转至分支会话「${child.title}」`,
          icon: <Icon name="source-branch" size={14} />,
          separatorBefore: forkItems.length === 0,
          onSelect: () => liveRef.current.onOpenTask?.(child.id, child.forkedFrom ? revealTargetForBranch(child.forkedFrom) : undefined)
        })
      } else if (children.length > 1) {
        forkItems.push({
          id: 'open-fork-children',
          label: `查看分支（${children.length}）`,
          icon: <Icon name="source-branch" size={14} />,
          separatorBefore: forkItems.length === 0,
          children: children.map(child => ({
            id: `open-fork-child:${child.id}`,
            label: child.title,
            hint: child.archived ? '已归档' : undefined,
            icon: <Icon name="source-branch" size={14} />,
            onSelect: () => liveRef.current.onOpenTask?.(child.id, child.forkedFrom ? revealTargetForBranch(child.forkedFrom) : undefined)
          })),
          onSelect: () => {}
        })
      }
    }
    return [
      ...(active && showStop !== false ? [{ id: 'stop', label: busy === 'stop' ? '正在停止…' : '停止任务',
        disabled: !ready || busy !== null, onSelect: () => perform('stop', () => liveRef.current.controller.stopTask(task.id)) }] : []),
      { id: 'rename', label: '重命名任务', separatorBefore: active && showStop !== false,
        onSelect: () => { if (liveRef.current.onRename) liveRef.current.onRename(); else setRenaming(true) } },
      { id: 'pin', label: task.pinned ? '取消置顶' : '置顶', onSelect: () => liveRef.current.controller.setTaskPinned(task.id, !task.pinned) },
      {
        id: 'unread',
        label: task.completionUnread ? '标为已读' : '标为未读',
        disabled: active,
        onSelect: () => liveRef.current.controller.setTaskUnread?.(task.id, !task.completionUnread)
      },
      {
        id: 'label',
        label: '颜色标记',
        submenuLayout: 'swatches',
        onSelect: () => {},
        children: [
          {
            id: 'label-clear',
            label: '清除标记',
            icon: <Icon name="close" size={12} />,
            disabled: !task.labelColor,
            onSelect: () => liveRef.current.controller.setTaskLabelColor(task.id, undefined)
          },
          ...SESSION_TASK_COLORS.map(item => ({
            id: `label-${item.color}`,
            label: task.labelColor === item.color ? `${item.label}（当前）` : item.label,
            swatch: `var(--task-label-${item.color})`,
            checked: task.labelColor === item.color,
            onSelect: () => liveRef.current.controller.setTaskLabelColor(task.id, item.color)
          }))
        ]
      },
      ...forkItems,
      ...(extraItems ?? []),
      { id: 'add-to-conversation', label: busy === 'reference' ? '正在添加…' : '添加到对话', separatorBefore: true,
        disabled: !ready || busy !== null, onSelect: () => perform('reference', () => liveRef.current.controller.addConversationReference(task.id)) },
      sessionTaskCopyMenu(task),
      openWithMenu,
      { id: 'export-bundle', label: '导出会话包…', disabled: busy !== null || !ready,
        onSelect: () => requestSessionExportDialog(task.id) },
      { id: 'export', label: '导出任务', disabled: busy !== null || !ready && task.status !== 'draft',
        onSelect: () => perform('export', () => liveRef.current.controller.exportTask(task.id)) },
      { id: 'archive', label: task.archived ? '恢复任务' : '归档任务', separatorBefore: true,
        onSelect: () => liveRef.current.controller.archiveTask(task.id, !task.archived) },
      { id: 'delete', label: busy === 'delete' ? '正在删除…' : '删除任务', danger: true, disabled: busy !== null,
        onSelect: () => perform('delete', () => liveRef.current.controller.deleteTask(task.id)) }
    ]
  }, [task, active, showStop, busy, ready, forkIndex, hasOpenTask, extraItems, openWithMenu])
  const dialogs = <>
    {renaming && <PromptDialog title="重命名任务" label="任务名称" initialValue={task.title}
      onConfirm={title => controller.renameTask(task.id, title)} onClose={() => setRenaming(false)} />}
  </>
  return { items, dialogs, busy }
}
