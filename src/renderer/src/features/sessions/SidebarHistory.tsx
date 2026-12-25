import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type JSX } from 'react'
import { toast } from '@renderer/core/toast'
import { getEngineSource } from '@renderer/core/engine/source'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { buildProjectGroups, isProjectTaskArchived, normalizeProjectPath, projectDisplayName, PROJECT_PREFERENCES_KEY, type ProjectGroup, type ProjectPreferences } from '../projects/project-preferences'
import { useProjectPreferences } from '../projects/useProjectPreferences'
import { SidebarTask } from './SidebarTask'
import { DEFAULT_SESSION_SORT, projectSidebarStatus, sortSessionSidebarTasks, type SessionSort } from './sidebar-task'
import { buildSessionForkIndex, type MessageRevealTarget } from './conversation-fork'
import type { SessionTask } from './state'
import type { SessionTaskActionController } from './useSessionTaskActions'
import { requestSessionImportDialog } from './session-portability'
import { requestPeerMeshDrawer } from '../mesh/peer-mesh-client'
import './sidebar-history.css'

const PAGE_SIZE = 6
const RECENT_INITIAL_SIZE = 12
const scopes = ['recent', 'projects', 'archived'] as const
type Scope = typeof scopes[number]
type SidebarProjectGroup = ProjectGroup | { key: '__independent__'; name: string; tasks: SessionTask[]; pinned: false; archived: false }
const groupKey = (group: SidebarProjectGroup): string => 'path' in group ? group.path : group.key

const sortFields = { activity: '按最后会话时间', created: '按创建时间', name: '按名称', color: '按标记颜色' }
const sortDirections = { desc: '降序', asc: '升序' }
const sortKey = 'aether.sidebar.session-sort.v1'

function readSort(): SessionSort {
  try {
    const value = JSON.parse(localStorage.getItem(sortKey) ?? 'null')
    if (typeof value?.field === 'string' && Object.hasOwn(sortFields, value.field) &&
        (value.direction === 'asc' || value.direction === 'desc')) return value
  } catch { /* Storage may be unavailable. */ }
  return DEFAULT_SESSION_SORT
}

function groupTasksByProject(tasks: readonly SessionTask[], preferences: ProjectPreferences, scope: 'current' | 'archived', sessionSort: SessionSort): SidebarProjectGroup[] {
  const groups = buildProjectGroups(tasks, preferences, scope, { includeRegistered: scope === 'current', sessionSort })
  const independent = sortSessionSidebarTasks(tasks.filter(task => !task.workspacePath && Boolean(task.archived) === (scope === 'archived')), sessionSort)
  // Independent sessions stay last in both collections, keeping project work primary.
  return independent.length ? [...groups, { key: '__independent__', name: '独立会话', tasks: independent, pinned: false, archived: false }] : groups
}

function scopeLabel(scope: Scope): string {
  return scope === 'recent' ? '最近任务' : scope === 'projects' ? '项目会话' : '归档任务'
}

export function SidebarHistory({ tasks, controller, selectedTaskId, visible, onOpen, onCreateTask, onMoveTask, projectPreferencesKey = PROJECT_PREFERENCES_KEY }: {
  tasks: readonly SessionTask[]
  controller: SessionTaskActionController
  selectedTaskId: string | null
  visible: boolean
  onOpen: (id: string, reveal?: MessageRevealTarget) => void
  /** Creates a task for a project path. null creates an independent task. */
  onCreateTask: (workspacePath: string | null) => void | Promise<void>
  /** Moves the execution workspace without changing the session identity. null unbinds to an independent session. */
  onMoveTask: (id: string, workspacePath: string | null) => void | Promise<void>
  /** Shares project names, pins, archives and sorting with the project page. */
  projectPreferencesKey?: string
}): JSX.Element {
  const { ready } = controller
  const forkIndex = useMemo(() => buildSessionForkIndex(tasks), [tasks])
  const [preferences, persistPreferences] = useProjectPreferences(projectPreferencesKey)
  const [renaming, setRenaming] = useState<SidebarProjectGroup | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [moving, setMoving] = useState(false)
  const draggedTaskId = useRef<string | null>(null)
  const moveBusy = useRef(false)
  const currentTasks = useRef(tasks)
  useLayoutEffect(() => { currentTasks.current = tasks }, [tasks])
  const mounted = useRef(true)
  const preferencesKeyRef = useRef(projectPreferencesKey)
  useLayoutEffect(() => { preferencesKeyRef.current = projectPreferencesKey }, [projectPreferencesKey])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const actionController = useRef(controller)
  useLayoutEffect(() => { actionController.current = controller }, [controller])
  // Streaming also replaces action closures. Forward row events to the latest
  // committed controller without invalidating every memoized history row.
  const taskActions = useMemo<SessionTaskActionController>(() => ({
    ready,
    renameTask: (id, title) => actionController.current.renameTask(id, title),
    archiveTask: (id, archived) => actionController.current.archiveTask(id, archived),
    deleteTask: id => actionController.current.deleteTask(id),
    stopTask: id => actionController.current.stopTask(id),
    exportTask: id => actionController.current.exportTask(id),
    addConversationReference: id => actionController.current.addConversationReference(id),
    setTaskPinned: (id, pinned) => actionController.current.setTaskPinned(id, pinned),
    setTaskUnread: (id, unread) => actionController.current.setTaskUnread?.(id, unread),
    setTaskLabelColor: (id, color) => actionController.current.setTaskLabelColor(id, color)
  }), [ready])
  const [sort, setSort] = useState(readSort)
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number; anchor: HTMLButtonElement } | null>(null)
  const lists = useMemo(() => ({
    recent: sortSessionSidebarTasks(tasks.filter(task => !isProjectTaskArchived(task, preferences)), sort),
    projects: groupTasksByProject(tasks, preferences, 'current', sort),
    archived: groupTasksByProject(tasks, preferences, 'archived', sort)
  }), [tasks, preferences, sort])
  const [scope, setScope] = useState<Scope>('recent')
  const [recentLimit, setRecentLimit] = useState(RECENT_INITIAL_SIZE)
  const [projectLimits, setProjectLimits] = useState<Record<string, number>>({})
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set())
  const [projectMenu, setProjectMenu] = useState<{ key: string; x: number; y: number; id: number; anchor: HTMLElement | null } | null>(null)
  const menuSequence = useRef(0)
  const positions = useRef({ recent: 0, projects: 0, archived: 0 })
  const scrollRef = useRef<HTMLDivElement>(null)
  const tabs = useRef<Partial<Record<Scope, HTMLButtonElement | null>>>({})
  const projectHeadingRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const selection = useRef<string | null>(null)
  const projectSelection = useRef<string | null>(null)
  const reveal = useRef<string | null>(null)
  const panelId = useId()
  const recentItems = lists.recent
  const archivedItems = lists.archived
  const items = scope === 'recent' ? recentItems : scope === 'archived' ? archivedItems : lists.projects
  const hasMore = scope === 'recent' && recentItems.length > recentLimit
  const projectGroups = scope === 'archived' ? archivedItems : lists.projects

  useLayoutEffect(() => {
    if (!selectedTaskId) { selection.current = null; projectSelection.current = null; reveal.current = null; return }
    const selectedTask = tasks.find(task => task.id === selectedTaskId)
    if (!selectedTask) return
    const nextScope: Scope = isProjectTaskArchived(selectedTask, preferences) ? 'archived' : scope === 'projects' ? 'projects' : 'recent'
    let index = -1
    let selectedProjectKey: string | null = null
    if (nextScope !== 'recent') {
      const group = lists[nextScope].find(candidate => candidate.tasks.some(task => task.id === selectedTaskId))
      if (group) {
        selectedProjectKey = nextScope + ':' + groupKey(group)
        index = group.tasks.findIndex(task => task.id === selectedTaskId)
      }
    } else index = recentItems.findIndex(task => task.id === selectedTaskId)
    if (index < 0) return
    const selectionChanged = selection.current !== selectedTaskId
    if (selectionChanged) {
      selection.current = selectedTaskId
      reveal.current = selectedTaskId
      if (scrollRef.current) positions.current[scope] = scrollRef.current.scrollTop
      setScope(nextScope)
    } else if (nextScope !== scope) return
    if (nextScope !== 'recent' && selectedProjectKey) {
      // Status polling must preserve a project the user deliberately folded.
      // Only navigation to a different session should reveal its group again.
      const selectionKey = selectedProjectKey + ':' + selectedTaskId
      if (projectSelection.current !== selectionKey) {
        reveal.current = selectedTaskId
        setCollapsedProjects(previous => {
          if (!previous.has(selectedProjectKey!)) return previous
          const next = new Set(previous); next.delete(selectedProjectKey!); return next
        })
      }
      projectSelection.current = selectionKey
      setProjectLimits(previous => {
        const required = Math.ceil((index + 1) / PAGE_SIZE) * PAGE_SIZE
        return (previous[selectedProjectKey!] ?? PAGE_SIZE) >= required ? previous : { ...previous, [selectedProjectKey!]: required }
      })
    } else setRecentLimit(previous => {
      const required = Math.ceil((index + 1) / PAGE_SIZE) * PAGE_SIZE
      return Math.max(previous, required)
    })
  }, [selectedTaskId, lists, recentItems, scope, tasks, preferences])

  useLayoutEffect(() => {
    if (visible && scrollRef.current) scrollRef.current.scrollTop = positions.current[scope]
  }, [scope, visible])

  useLayoutEffect(() => {
    const root = scrollRef.current
    if (!visible || !root || !reveal.current || !root.clientHeight) return
    const row = root.querySelector<HTMLElement>('[data-task-id="' + CSS.escape(reveal.current) + '"]')
    if (!row || row.closest('[data-collapsed="true"]')) return
    const bounds = root.getBoundingClientRect(), target = row.getBoundingClientRect()
    if (target.top < bounds.top) root.scrollTop -= bounds.top - target.top
    else if (target.bottom > bounds.bottom) root.scrollTop += target.bottom - bounds.bottom
    positions.current[scope] = root.scrollTop
    reveal.current = null
  }, [scope, recentLimit, projectLimits, collapsedProjects, visible, selectedTaskId, projectGroups, recentItems, archivedItems])

  const toggleProject = (key: string): void => setCollapsedProjects(previous => {
    const next = new Set(previous)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })

  const toggleProjectPin = (key: string): void => {
    if (key === '__independent__') return
    persistPreferences(previous => ({ pinnedPaths: previous.pinnedPaths.includes(key)
      ? previous.pinnedPaths.filter(path => path !== key) : [...previous.pinnedPaths, key] }))
  }

  const startDrag = useCallback((id: string): void => {
    draggedTaskId.current = id
    setDropTarget(null)
  }, [])

  const clearDrag = useCallback((): void => {
    draggedTaskId.current = null
    setDropTarget(null)
  }, [])

  const selectScope = (next: Scope): void => {
    if (next === scope) return
    clearDrag()
    if (scrollRef.current) positions.current[scope] = scrollRef.current.scrollTop
    reveal.current = null
    setProjectMenu(null)
    setScope(next)
  }

  const toggleProjectArchive = async (group: SidebarProjectGroup): Promise<void> => {
    const source = getEngineSource()
    if (!group.archived && !await confirmDialog({ title: '归档项目',
      body: `归档“${group.name}”后，可在“归档”中查看和恢复。已有任务与磁盘文件会保留，正在进行的任务不受影响。`, confirmText: '归档' })) return
    if (!mounted.current || source !== getEngineSource() || preferencesKeyRef.current !== projectPreferencesKey) return
    persistPreferences(previous => ({ archivedPaths: group.archived ? previous.archivedPaths.filter(path => path !== groupKey(group))
      : [...previous.archivedPaths, groupKey(group)] }))
    setProjectMenu(null)
  }

  const showMoreProjectTasks = (key: string, total: number): void => setProjectLimits(previous => ({
    ...previous,
    [key]: Math.min(total, (previous[key] ?? PAGE_SIZE) + PAGE_SIZE)
  }))

  // 收起多显示的会话：恢复默认条数。选中会话在后面的页时，上方 effect 会自动扩到能看见它。
  const hideMoreProjectTasks = (key: string): void => setProjectLimits(previous => {
    if (!(key in previous)) return previous
    const next = { ...previous }
    delete next[key]
    return next
  })

  const createTask = (workspacePath: string | null): void => {
    void Promise.resolve(onCreateTask(workspacePath)).catch(error => toast.error(error instanceof Error ? error.message : '无法新建会话，请重试。'))
  }

  const moveTask = async (id: string, group: SidebarProjectGroup): Promise<void> => {
    if (moveBusy.current) return
    const task = currentTasks.current.find(item => item.id === id)
    const project = 'path' in group ? group : null
    if (!task || task.status === 'running' || task.status === 'waiting' || group.archived || scope !== 'projects') return
    if (project) {
      if (task.workspacePath && normalizeProjectPath(task.workspacePath) === project.path) return
    } else if (!task.workspacePath) {
      return
    }
    const sourceDirectory = task.workspacePath
    moveBusy.current = true
    setMoving(true)
    try {
      const dialog = project
        ? sourceDirectory
          ? {
              title: '切换主工作区',
              body: `将“${task.title}”的主工作区从\n${sourceDirectory}\n切换到\n${project.directory}\n\n保留原会话 ID、历史和草稿。只切换后续执行的目录，不搬迁任何文件。`,
              confirmText: '切换工作区'
            }
          : {
              title: '绑定项目工作区',
              body: `将独立会话“${task.title}”绑定到项目目录\n${project.directory}\n\n保留原会话 ID、历史和草稿。只设置后续执行的目录，不搬迁任何文件。`,
              confirmText: '绑定工作区'
            }
        : {
            title: '解绑项目工作区',
            body: `将“${task.title}”从\n${sourceDirectory}\n解绑并移入独立会话\n\n保留原会话 ID、历史和草稿。不删除或搬迁任何文件。`,
            confirmText: '解绑工作区'
          }
      const confirmed = await confirmDialog(dialog)
      if (!confirmed || !mounted.current) return
      const latest = currentTasks.current.find(item => item.id === id)
      if (!latest || latest.workspacePath !== sourceDirectory || latest.status === 'running' || latest.status === 'waiting') return
      await onMoveTask(id, project ? project.directory : null)
    } catch (error) {
      if (mounted.current) toast.error(error instanceof Error ? error.message : '无法切换工作区，请重试。')
    } finally {
      clearDrag()
      if (mounted.current) setMoving(false)
      moveBusy.current = false
    }
  }

  const menuItems = (group: SidebarProjectGroup): ContextMenuItem[] => {
    const viewKey = scope + ':' + groupKey(group)
    const collapsed = collapsedProjects.has(viewKey)
    const pinned = group.pinned
    const hasMore = group.tasks.length > (projectLimits[viewKey] ?? PAGE_SIZE)
    return [
      { id: 'new', label: '新建会话', icon: <Icon name="plus" size={14} />, disabled: group.archived,
        hint: group.archived ? '请先恢复项目' : undefined, onSelect: () => createTask(groupKey(group) === '__independent__' ? null : groupKey(group)) },
      ...(groupKey(group) === '__independent__' ? [] : [
        { id: 'pin', label: pinned ? '取消置顶项目' : '置顶项目', icon: <Icon name={pinned ? 'pin' : 'pin-outline'} size={14} />, separatorBefore: true, onSelect: () => toggleProjectPin(groupKey(group)) },
        { id: 'rename', label: '修改显示名称', icon: <Icon name="pencil" size={14} />, onSelect: () => setRenaming(group) },
        ...(preferences.names[groupKey(group)] ? [{ id: 'reset-name', label: '恢复目录名称', icon: <Icon name="undo" size={14} />,
          onSelect: () => persistPreferences(previous => { const names = { ...previous.names }; delete names[groupKey(group)]; return { names } }) }] : []),
        { id: 'archive', label: group.archived ? '恢复项目' : '归档项目', icon: <Icon name={group.archived ? 'undo' : 'archive'} size={14} />,
          onSelect: () => { void toggleProjectArchive(group) } }
      ]),
      { id: 'collapse', label: collapsed ? '展开项目' : '收起项目', icon: <Icon name={collapsed ? 'chevron-down' : 'chevron-up'} size={14} />, separatorBefore: true, onSelect: () => toggleProject(viewKey) },
      ...(hasMore ? [{ id: 'more', label: '显示更多会话', hint: '每次 ' + PAGE_SIZE + ' 条', onSelect: () => { showMoreProjectTasks(viewKey, group.tasks.length); setCollapsedProjects(previous => { const next = new Set(previous); next.delete(viewKey); return next }) } }] : []),
      ...((projectLimits[viewKey] ?? PAGE_SIZE) > PAGE_SIZE ? [{ id: 'less', label: '隐藏更多会话', hint: '保留前 ' + PAGE_SIZE + ' 条', onSelect: () => hideMoreProjectTasks(viewKey) }] : [])
    ]
  }

  const applySort = (next: SessionSort): void => {
    setSort(next)
    positions.current = { recent: 0, projects: 0, archived: 0 }
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    try { localStorage.setItem(sortKey, JSON.stringify(next)) } catch { /* Keep the in-memory choice. */ }
  }
  const sortItems = (): ContextMenuItem[] => [
    ...(Object.keys(sortFields) as SessionSort['field'][]).map(field => ({
      id: field, label: sortFields[field], icon: sort.field === field && <Icon name="check" size={14} />,
      onSelect: () => applySort({ field, direction: field === sort.field ? sort.direction : field === 'name' || field === 'color' ? 'asc' : 'desc' })
    })),
    ...(Object.keys(sortDirections) as SessionSort['direction'][]).map(direction => ({
      id: direction, label: sortDirections[direction], separatorBefore: direction === 'desc',
      icon: sort.direction === direction && <Icon name="check" size={14} />,
      onSelect: () => applySort({ ...sort, direction })
    }))
  ]

  const historyMenuItems = (): ContextMenuItem[] => [
    {
      id: 'peer-mesh',
      label: '设备协同…',
      title: '局域网与物联网设备协同（发现、配对、会话同步与调度）',
      icon: <Icon name="globe" size={14} />,
      disabled: !ready,
      onSelect: () => requestPeerMeshDrawer()
    },
    {
      id: 'import-session',
      label: '导入会话…',
      title: '导入会话包（.aether-session）',
      icon: <Icon name="download" size={14} />,
      disabled: !ready,
      onSelect: () => requestSessionImportDialog()
    },
    {
      id: 'sort',
      label: '会话排序',
      hint: `${sortFields[sort.field]} · ${sort.direction === 'desc' ? '降序' : '升序'}`,
      icon: <Icon name="sort" size={14} />,
      separatorBefore: true,
      children: sortItems(),
      onSelect: () => undefined
    }
  ]

  return <section className="work-sidebar__history" aria-label="会话历史">
    <div className="work-sidebar__history-toolbar">
    <div className="work-sidebar__history-tabs" role="tablist" aria-label="任务列表">
      {scopes.map(value => <button key={value} ref={element => { tabs.current[value] = element }} type="button"
        className="work-sidebar__history-tab" role="tab"
        aria-selected={scope === value} aria-controls={panelId} tabIndex={scope === value ? 0 : -1}
        onClick={() => selectScope(value)} onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const index = scopes.indexOf(value)
          const next = event.key === 'Home' ? scopes[0] : event.key === 'End' ? scopes.at(-1)! : scopes[(index + (event.key === 'ArrowRight' ? 1 : -1) + scopes.length) % scopes.length]
          selectScope(next)
          tabs.current[next]?.focus()
        }}>{value === 'recent' ? '最近' : value === 'projects' ? '项目' : '归档'}</button>)}
    </div>
    <button type="button" className="work-sidebar__history-sort" aria-label="会话更多操作" aria-haspopup="menu"
      aria-expanded={!!sortMenu} title="会话更多操作（设备协同、导入会话、排序）"
      onClick={event => {
        const anchor = event.currentTarget
        const { right, bottom } = anchor.getBoundingClientRect()
        setSortMenu(sortMenu ? null : { anchor, x: right - 208, y: bottom + 4 })
      }}><Icon name="dots-horizontal" size={15} /></button>
    {sortMenu && <ContextMenu {...sortMenu} ariaLabel="会话更多操作" items={historyMenuItems()}
      onDismiss={() => sortMenu.anchor.focus()} onClose={() => setSortMenu(null)} />}
    </div>
    <div key={scope} id={panelId} ref={scrollRef} className="work-sidebar__recent" role="tabpanel"
      aria-label={scopeLabel(scope)} tabIndex={0}
      onScroll={event => { positions.current[scope] = event.currentTarget.scrollTop }}>
      {scope !== 'recent' ? projectGroups.map(group => {
        const viewKey = scope + ':' + groupKey(group)
        const project = 'path' in group ? group : null
        const targetKey = groupKey(group)
        const acceptsDrop = (event: DragEvent<HTMLElement>): boolean => {
          if (scope !== 'projects' || group.archived || moving || moveBusy.current ||
            !event.dataTransfer.types.includes('application/x-aether-session-workspace')) return false
          const id = draggedTaskId.current
          const task = id ? currentTasks.current.find(item => item.id === id) : null
          if (!task || task.status === 'running' || task.status === 'waiting') return false
          return project
            ? !task.workspacePath || normalizeProjectPath(task.workspacePath) !== project.path
            : Boolean(task.workspacePath)
        }
        const readDroppedId = (event: DragEvent<HTMLElement>): string | null => {
          const raw = event.dataTransfer.getData('application/x-aether-session-workspace')
          if (!raw) return null
          try {
            const value: unknown = JSON.parse(raw)
            const id = value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' ? value.id : null
            return id && currentTasks.current.some(task => task.id === id) ? id : null
          } catch { return null }
        }
        const collapsed = collapsedProjects.has(viewKey)
        const groupLimit = projectLimits[viewKey] ?? PAGE_SIZE
        const shownTasks = group.tasks.slice(0, groupLimit)
        const groupHasMore = group.tasks.length > groupLimit
        const status = projectSidebarStatus(group.tasks, ready, { includeArchived: scope === 'archived' })
        // 展开时运行中的会话行自己就在转圈，项目标题再转一份是重复噪声；
        // 只有收起后才用标题转圈汇总运行态。待授权/未读等需要行动的状态不受影响。
        const headingStatus = status && !status.active ? status : collapsed ? status : undefined
        const headingId = panelId + '-' + groupKey(group).replace(/[^a-zA-Z0-9_-]/g, '-')
        const isDropTarget = dropTarget === targetKey || undefined
        return <section key={targetKey} className="work-sidebar__project-group" data-project-key={targetKey}
          data-collapsed={collapsed || undefined} data-workspace-drop-target={isDropTarget} aria-labelledby={headingId}
          onDragEnter={event => {
            if (!acceptsDrop(event)) return
            event.preventDefault()
            setDropTarget(targetKey)
          }}
          onDragOver={event => {
            if (!acceptsDrop(event)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            if (dropTarget !== targetKey) setDropTarget(targetKey)
          }}
          onDragLeave={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null))
              setDropTarget(current => current === targetKey ? null : current)
          }}
          onDrop={event => {
            if (!acceptsDrop(event)) return
            event.preventDefault()
            event.stopPropagation()
            const id = readDroppedId(event)
            clearDrag()
            if (id) void moveTask(id, group)
          }}>
          <div className="work-sidebar__project-heading-row" data-workspace-drop-target={isDropTarget}
            onContextMenu={event => {
            event.preventDefault(); event.stopPropagation()
            setProjectMenu({ key: groupKey(group), id: ++menuSequence.current, x: event.clientX, y: event.clientY, anchor: projectHeadingRefs.current[groupKey(group)] })
          }}>
            <button type="button" ref={element => { projectHeadingRefs.current[groupKey(group)] = element }} id={headingId}
              className="work-sidebar__project-heading" aria-expanded={!collapsed}
              aria-label={group.name + '，' + group.tasks.length + ' 个会话' + (collapsed ? '，已收起' : '，已展开') + (status ? '，' + status.detail : '')}
              title={(groupKey(group) === '__independent__' ? '没有绑定项目目录的会话' : groupKey(group)) + (status ? '\n' + status.detail : '')}
              onClick={() => toggleProject(viewKey)}
              onKeyDown={event => {
              if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
              event.preventDefault(); event.stopPropagation()
              const rect = event.currentTarget.getBoundingClientRect()
              setProjectMenu({ key: groupKey(group), id: ++menuSequence.current, x: rect.left, y: rect.bottom + 4, anchor: event.currentTarget })
              }}>
              <Icon name={collapsed ? 'folder-outline' : 'folder-open-outline'} size={16} className="work-sidebar__project-icon" aria-hidden="true" />
              <span className="work-sidebar__project-name">{group.name}</span>
              {group.pinned ? <Icon name="pin" size={12} className="work-sidebar__project-pin" aria-label="已置顶" /> : null}
              <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={13} className="work-sidebar__project-chevron" aria-hidden="true" />
              {headingStatus ? <span className="work-sidebar__project-status" data-project-status={headingStatus.kind}
                role="img" aria-label={headingStatus.detail} title={headingStatus.detail}>
                {headingStatus.active ? <Spinner size={14} variant="pulse" />
                  : headingStatus.kind === 'unread' ? <i className="work-sidebar__completion-dot" aria-hidden="true" />
                  : headingStatus.icon ? <Icon name={headingStatus.icon} size={14} aria-hidden="true" /> : null}
                {headingStatus.count > 1 ? <span aria-hidden="true">{headingStatus.count}</span> : null}
              </span> : null}
            </button>
            {!group.archived && <button type="button" className="work-sidebar__project-create" title="在此项目中新建会话" aria-label={'在' + group.name + '中新建会话'}
              onClick={event => { event.stopPropagation(); createTask(groupKey(group) === '__independent__' ? null : groupKey(group)) }}>
              <Icon name="plus" size={15} />
            </button>}
          </div>
          <div className="work-sidebar__project-content" data-collapsed={collapsed || undefined} inert={collapsed}>
            <div>
              {shownTasks.map(task => <SidebarTask key={task.id} task={task} controller={taskActions} projectName={group.name}
                selected={task.id === selectedTaskId} onOpen={onOpen} forkIndex={forkIndex}
                onDragStart={scope === 'projects' && !group.archived && !moving && task.status !== 'running' && task.status !== 'waiting'
                  ? startDrag : undefined}
                onDragEnd={clearDrag} />)}
              {groupHasMore ? <button type="button" className="work-sidebar__project-more"
                onClick={() => showMoreProjectTasks(viewKey, group.tasks.length)}>
                展开显示
              </button> : null}
            </div>
          </div>
          {projectMenu?.key === groupKey(group) ? <ContextMenu key={projectMenu.id} x={projectMenu.x} y={projectMenu.y}
            anchor={projectHeadingRefs.current[groupKey(group)]} closeOnAnchorPointerDown items={menuItems(group)}
            onClose={() => setProjectMenu(current => current?.id === projectMenu.id ? null : current)} /> : null}
        </section>
      }) : recentItems.slice(0, recentLimit).map(task => <SidebarTask key={task.id} task={task} controller={taskActions}
        projectName={task.workspacePath ? projectDisplayName(task.workspacePath, preferences) : undefined}
        selected={task.id === selectedTaskId} onOpen={onOpen} forkIndex={forkIndex} />)}
      {!items.length ? <p>{scope === 'recent' ? '开始后，任务会保存在这里。' : scope === 'projects' ? '暂无项目会话。' : '暂无归档任务。'}</p> : null}
      {hasMore ? <button type="button" className="work-sidebar__history-more"
        onClick={() => setRecentLimit(previous => Math.min(recentItems.length, previous + PAGE_SIZE))}>
        展开显示
      </button> : null}
    </div>
    {renaming && <PromptDialog title="修改项目显示名称" label="项目名称" initialValue={renaming.name} confirmLabel="保存"
      validate={value => !value ? '项目名称不能为空' : value.length > 80 ? '项目名称不能超过 80 个字符' : null}
      onConfirm={value => persistPreferences(previous => ({ names: { ...previous.names, [groupKey(renaming)]: value } }))}
      onClose={() => setRenaming(null)} />}
  </section>
}
