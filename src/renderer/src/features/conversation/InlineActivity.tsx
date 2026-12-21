import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { EngineFileChange } from '@shared/ipc'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { useCollapseMemory } from './shared/useCollapseMemory'
import type { ChatFileContext } from './shared/chat-link'
import { sessionPageRange } from '../sessions/view-performance'
import { SESSION_INLINE_ACTIVITY_PAGE_SIZE, sessionActivitySummary } from './inline-activity-state'
import { ToolActivity as ToolActivityRow } from './ToolActivity'
import { sessionToolTarget } from './message-timeline'
import { sessionActivityGroups } from './activity-groups'
import { getEngineSource } from '@renderer/core/engine/source'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import { quietToolIcon } from './shared/quiet-tool-icon'
import { presentDirectoryListing, recoveredInvalidArgumentToolIds } from './tool-feedback'
import './inline-activity.css'

const pagePositions = new Map<string, number | null>()

/** Keep paged receipts and their original diagnostics beside the conversation. */
export function InlineActivity({ tools: receipts, fileContext, onOpenFile, onOpenChange, revealTool, expanded = false, contained = false, groupRepeated = true, turnRunning, active = true, readOnly = false }: {
  tools: ToolActivity[]; fileContext: ChatFileContext; onOpenFile?: (path: string) => void
  onOpenChange?: (change: EngineFileChange) => void
  revealTool?: { toolId: string; revision: number } | null
  expanded?: boolean
  contained?: boolean
  groupRepeated?: boolean
  turnRunning?: boolean
  active?: boolean
  readOnly?: boolean
}): JSX.Element | null {
  const tools = useMemo(() => receipts.filter(isVisibleToolActivity).map(tool => presentDirectoryListing(tool, fileContext)), [receipts, fileContext])
  const [manual, setManual] = useCollapseMemory(`work-process:${fileContext.sessionId}:${tools[0]?.id}`)
  const pageKey = contained ? `${getEngineSource()}:${fileContext.sessionId}:${tools[0]?.id}:${turnRunning ? 'live' : 'settled'}` : ''
  const [pageSelection, setPageSelection] = useState(() => ({ key: pageKey, page: pagePositions.get(pageKey) ?? null }))
  const selectedPage = pageSelection.key === pageKey ? pageSelection.page : pagePositions.get(pageKey) ?? null
  const setSelectedPage = useCallback((page: number | null): void => {
    setPageSelection({ key: pageKey, page })
    if (!pageKey) return
    pagePositions.set(pageKey, page)
    if (pagePositions.size > 200) pagePositions.delete(pagePositions.keys().next().value!)
  }, [pageKey])
  const activity = useRef<HTMLElement>(null)
  const detailId = useId()
  const pageSize = contained ? 100 : SESSION_INLINE_ACTIVITY_PAGE_SIZE
  const summary = useMemo(() => sessionActivitySummary(tools, fileContext.workspaceRoot), [tools, fileContext.workspaceRoot])
  // The command card already contains the same invocation and running status.
  const commandCards = useMemo(() => new Set(tools.filter(tool =>
    tool.commandJob && !tool.commandJob.background &&
    !tool.metadata?.archiveOutputOnly && tool.name !== 'read_file' &&
    !['subagent', 'subagent_start'].includes(tool.name) && !tool.subagent && !tool.subagentRef).map(tool => tool.id)), [tools])
  const commandCard = tools.length === 1 && commandCards.has(tools[0].id) ? tools[0] : null
  useLayoutEffect(() => {
    if (!contained) return
    const viewport = activity.current?.closest('[data-process-scroll]')
    const first = (): void => setSelectedPage(0)
    const latest = (): void => setSelectedPage(null)
    viewport?.addEventListener('work-process-first', first)
    viewport?.addEventListener('work-process-latest', latest)
    return () => {
      viewport?.removeEventListener('work-process-first', first)
      viewport?.removeEventListener('work-process-latest', latest)
    }
  }, [contained, setSelectedPage])
  useLayoutEffect(() => {
    if (!revealTool) return
    const index = tools.findIndex(tool => tool.id === revealTool.toolId)
    if (index < 0) return
    setManual(true)
    setSelectedPage(Math.floor(index / pageSize))
  }, [revealTool, tools, setManual, pageSize, setSelectedPage])
  const open = expanded || Boolean(commandCard) || (manual ?? false)
  // The owning process animates expanded receipts as one stable block.
  const presence = useMotionPresence(!expanded && open)
  if (!summary) return null
  const { tool, state, label, target } = summary
  const fullTarget = sessionToolTarget(tool, undefined, true)
  // Open at the live operation, then retain that page while the user reads it.
  const defaultIndex = state === 'running' || state === 'waiting' ? tools.indexOf(tool) : tools.length - 1
  const range = sessionPageRange(tools.length, selectedPage ?? Math.floor(defaultIndex / pageSize), pageSize)
  const visible = tools.slice(range.start, range.end)
  const groups = contained && groupRepeated && !turnRunning ? sessionActivityGroups(visible) : visible.map(tool => [tool])
  const recoveredIds = useMemo(() => recoveredInvalidArgumentToolIds(tools), [tools])
  const renderTool = (item: ToolActivity): ReactNode => <ToolActivityRow key={item.id} tool={item} fileContext={fileContext}
    onOpenFile={onOpenFile} onOpenChange={onOpenChange} turnRunning={turnRunning} active={active && open} readOnly={readOnly}
    recovered={recoveredIds.has(item.id)}
    revealRevision={revealTool?.toolId === item.id ? revealTool.revision : undefined} />
  const body = <div id={detailId} className="process__body work-inline-activity__body" role="region" aria-label="活动详情">
    {groups.map(group => commandCards.has(group[0].id) ? <div key={group[0].id}>{renderTool(group[0])}</div> : (
      <div className="work-inline-activity__item" key={group[0].id}>
        {group.length > 1 ? <SessionActivityGroup tools={group} fileContext={fileContext} revealTool={revealTool}>
          {group.map(renderTool)}
        </SessionActivityGroup> : renderTool(group[0])}
      </div>
    ))}
    {range.pages > 1 ? (
      <nav className="work-inline-activity__pages" aria-label="活动分页">
        <button type="button" disabled={range.page === 0} onClick={() => setSelectedPage(range.page - 1)}>上一页</button>
        <span>{range.start + 1}–{range.end} / {tools.length}</span>
        <button type="button" disabled={range.page === range.pages - 1} onClick={() => setSelectedPage(range.page + 1)}>下一页</button>
        {range.page !== range.pages - 1 ? <button type="button" onClick={() => setSelectedPage(range.pages - 1)}>最新活动</button> : null}
      </nav>
    ) : null}
  </div>
  return (
    <section ref={activity} className={`work-inline-activity${expanded ? ' work-inline-activity--expanded' : ''}`} data-tool-count={tools.length}>
      {!expanded && !commandCard ? <button
        type="button"
        className={`work-process work-process--${state}`}
        title={`${label}${fullTarget ? ` · ${fullTarget}` : ''}，${open ? '收起' : '展开'}活动详情`}
        aria-label={`${label}${target ? ` · ${target}` : ''}，${open ? '收起' : '展开'}活动详情`}
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => {
          if (!open) setSelectedPage(range.page)
          setManual(!open)
        }}
      >
        <Icon name={state === 'running' ? quietToolIcon(tool.name) : state === 'done' ? 'check' : state === 'error' || state === 'interrupted' ? 'alert-circle' : 'circle-dot'} size={14} />
        <span className="work-process__label">{label}</span>
        {target ? <span className="work-process__target">{target}</span> : null}
        <Icon name="chevron-right" size={12} className="work-inline-activity__chevron" />
      </button> : null}
      {expanded ? body : presence.present ? <div className="ui-motion-collapse" {...presence.motionProps}><div className="ui-motion-collapse__content">
        {body}
      </div></div> : null}
    </section>
  )
}

function SessionActivityGroup({ tools, fileContext, revealTool, children }: {
  tools: ToolActivity[]; fileContext: ChatFileContext; children: ReactNode
  revealTool?: { toolId: string; revision: number } | null
}): JSX.Element {
  const first = tools[0], id = useId()
  const [memory, setOpen] = useCollapseMemory(`work-activity-group:${getEngineSource()}:${fileContext.sessionId}:${first.id}:settled`)
  const open = memory ?? false
  const consumed = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (!revealTool || consumed.current === revealTool.revision || !tools.some(tool => tool.id === revealTool.toolId)) return
    consumed.current = revealTool.revision
    setOpen(true)
  }, [revealTool, tools, setOpen])
  const label = toolDisplayName(first.name)
  const target = sessionToolTarget(first, fileContext.workspaceRoot)
  const presence = useMotionPresence(open)
  return <div className="work-activity-group" data-operation-count={tools.length}>
    <button type="button" className="work-activity-group__toggle" aria-expanded={open} aria-controls={id}
      aria-label={`${open ? '收起' : '展开'} ${label} · ${target} · ${tools.length} 次`}
      onClick={() => setOpen(!open)}>
      <Icon name={quietToolIcon(first.name)} size={14} />
      <span className="work-activity-group__label">{label}</span>
      <span className="work-activity-group__target" title={sessionToolTarget(first, undefined, true)}>{target}</span>
      <span className="work-activity-group__count">{tools.length} 次</span>
      <Icon name="chevron-right" size={12} className="work-activity-group__chevron" />
    </button>
    {presence.present ? <div className="ui-motion-collapse" {...presence.motionProps}><div className="ui-motion-collapse__content">
      <div id={id} className="work-activity-group__body">{children}</div>
    </div></div> : null}
  </div>
}
