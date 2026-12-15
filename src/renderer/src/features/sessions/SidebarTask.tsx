import { memo, useEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useExtensionMenuItems } from '../extensions'
import { extensionIcon } from '@renderer/app/navigation'
import type { SessionTask } from './state'
import { getForkChildren, resolveForkParent, type MessageRevealTarget, type SessionForkIndex } from './conversation-fork'
import { SESSION_TASK_COLORS, sessionSidebarStatus } from './sidebar-task'
import { useSessionTaskActions, type SessionTaskActionController } from './useSessionTaskActions'
import './sidebar-task.css'

export const SESSION_WORKSPACE_DRAG_MIME = 'application/x-aether-session-workspace'

export const SidebarTask = memo(function SidebarTask({ task, controller, selected, onOpen, forkIndex, onDragStart, onDragEnd }: {
  task: SessionTask
  controller: SessionTaskActionController
  selected: boolean
  onOpen: (id: string, reveal?: MessageRevealTarget) => void
  forkIndex?: SessionForkIndex
  onDragStart?: (id: string) => void
  onDragEnd?: () => void
}): JSX.Element {
  const [menuPosition, setMenuPosition] = useState<{ id: number; x: number; y: number } | null>(null)
  const [overflowPx, setOverflowPx] = useState(0)
  const menuSequence = useRef(0)
  const taskButtonRef = useRef<HTMLButtonElement>(null)
  const titleRef = useRef<HTMLSpanElement>(null)
  const hoverMeasureFrame = useRef<number | null>(null)
  useEffect(() => () => {
    if (hoverMeasureFrame.current !== null) cancelAnimationFrame(hoverMeasureFrame.current)
  }, [])
  const { items, dialogs, busy } = useSessionTaskActions(task, controller, { forkIndex, onOpenTask: onOpen })
  const pluginItems = useExtensionMenuItems('session.context', { sessionId: task.id, workspacePath: task.workspacePath, engineReady: controller.ready })
  const status = sessionSidebarStatus(task, controller.ready, busy === 'stop')
  const unread = task.status === 'done' && task.completionUnread === true
  const showStatus = status.kind !== 'draft' && (task.status !== 'done' || unread)
  const statusLabel = unread ? '已完成，未查看' : status.label
  const statusText: Record<string, string> = {
    permission: status.label, question: status.label,
    // Auto-resuming source guard: name the wait instead of an empty slot.
    waiting: status.label,
    error: '失败', interrupted: '已中断', disconnected: '连接中断', stopped: '已停止'
  }
  const label = SESSION_TASK_COLORS.find(item => item.color === task.labelColor)?.label
  const forkParent = forkIndex ? resolveForkParent(task, forkIndex) : null
  const forkChildren = forkIndex ? getForkChildren(task.id, forkIndex) : []
  const description = [task.title, showStatus && statusLabel, task.pinned && '已置顶', label && `${label}标记`].filter(Boolean).join(' · ')
  const forkTooltip = [
    forkParent ? `分支自：${forkParent.parentTitle}${forkParent.parentTask ? '' : '（已删除）'}` : null,
    forkChildren.length ? `包含 ${forkChildren.length} 个分支` : null
  ].filter(Boolean).join(' · ')
  const fullTitle = forkTooltip ? `${description}\n${forkTooltip}` : description
  return <div className={`work-sidebar__task-row${task.archived ? ' work-sidebar__archived-row' : ''}`} data-task-id={task.id}
    data-selected={selected || undefined} data-unread={unread || undefined} data-pinned={task.pinned || undefined}
    data-fork-origin={task.forkedFrom?.sourceSessionId || undefined}
    data-fork-count={forkChildren.length || undefined}
    data-menu-open={Boolean(menuPosition) || undefined}
    onMouseEnter={() => {
      if (hoverMeasureFrame.current !== null) cancelAnimationFrame(hoverMeasureFrame.current)
      // 等 hover 缩窄标题区后再测真实溢出宽度，避免短标题误触发滚动。
      hoverMeasureFrame.current = requestAnimationFrame(() => {
        hoverMeasureFrame.current = null
        const element = titleRef.current
        if (!element) return
        const diff = element.scrollWidth - element.clientWidth
        setOverflowPx(diff > 2 ? Math.ceil(diff) : 0)
      })
    }}
    onMouseLeave={() => {
      if (hoverMeasureFrame.current !== null) {
        cancelAnimationFrame(hoverMeasureFrame.current)
        hoverMeasureFrame.current = null
      }
      setOverflowPx(0)
    }}
    onContextMenu={event => {
      // Portaled menu events still bubble through React; only the actual task
      // row owns the context-menu trigger, otherwise the menu can reopen itself.
      if (!event.currentTarget.contains(event.target as Node)) return
      event.preventDefault()
      event.stopPropagation()
      setMenuPosition({ id: ++menuSequence.current, x: event.clientX, y: event.clientY })
    }}
    onKeyDown={event => {
      if (!event.currentTarget.contains(event.target as Node)) return
      if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
        event.preventDefault()
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        setMenuPosition({ id: ++menuSequence.current, x: rect.left, y: rect.bottom + 4 })
      }
    }}>
    <button ref={taskButtonRef} type="button" className="work-sidebar__task" title={fullTitle} aria-label={description}
      aria-haspopup="menu" aria-expanded={Boolean(menuPosition)} aria-keyshortcuts="Shift+F10"
      draggable={Boolean(onDragStart)}
      onDragStart={event => {
        if (!onDragStart) return
        event.dataTransfer.setData(SESSION_WORKSPACE_DRAG_MIME, JSON.stringify({ id: task.id }))
        event.dataTransfer.effectAllowed = 'move'
        onDragStart(task.id)
      }}
      onDragEnd={() => onDragEnd?.()}
      aria-current={selected ? 'true' : undefined} onClick={() => onOpen(task.id)}>
      {label ? <i className="work-task-label-dot" data-label-color={task.labelColor} aria-hidden="true" /> : null}
      {forkParent ? <Icon name="source-branch" size={12} className="work-sidebar__task-fork-icon" aria-hidden="true" /> : null}
      <span
        ref={titleRef}
        className="work-sidebar__task-title"
        data-overflow={overflowPx > 0 ? 'true' : undefined}
        style={overflowPx > 0 ? ({
          '--task-title-overflow': `${overflowPx}px`,
          '--task-title-scroll-duration': `${Math.max(2.5, overflowPx / 36).toFixed(2)}s`
        } as CSSProperties) : undefined}
      >
        <span className="work-sidebar__task-title-text">{task.title}</span>
      </span>
      {!showStatus && forkChildren.length > 0 ? <span className="work-sidebar__task-fork-count" aria-hidden="true">
        <Icon name="source-branch" size={11} />
        <span>{forkChildren.length}</span>
      </span> : null}
      {showStatus ? <span className="work-sidebar__task-status" data-task-status={status.kind}
        data-text-status={Boolean(statusText[status.kind]) || undefined} role="img" aria-label={statusLabel} title={statusLabel}>
        {unread ? <i className="work-sidebar__completion-dot" aria-hidden="true" />
          : status.active ? <Spinner size={14} /> : statusText[status.kind]}
      </span> : null}
    </button>
    <div className="work-sidebar__task-actions" aria-label={`${task.title}的操作`}>
      <button type="button" className={task.pinned ? 'work-sidebar__pin' : undefined}
        title={task.pinned ? '取消置顶' : '置顶'} aria-label={task.pinned ? '取消置顶' : '置顶'}
        aria-pressed={Boolean(task.pinned)} onClick={() => controller.setTaskPinned(task.id, !task.pinned)}>
        <Icon name={task.pinned ? 'pin' : 'pin-outline'} size={15} className="work-sidebar__pin-icon" />
      </button>
    </div>
    {menuPosition ? <ContextMenu key={menuPosition.id} x={menuPosition.x} y={menuPosition.y} anchor={taskButtonRef.current}
      items={[...items, ...pluginItems.map((item, index) => ({ ...item, separatorBefore: index === 0, icon: item.icon ? <Icon name={extensionIcon(item.icon)} size={14} /> : undefined }))]} onClose={() => setMenuPosition(current => current?.id === menuPosition.id ? null : current)} /> : null}
    {dialogs}
  </div>
})
