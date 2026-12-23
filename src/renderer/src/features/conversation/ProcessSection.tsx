import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from '@renderer/ui/icons'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { useCollapseMemory } from './shared/useCollapseMemory'
import { ProcessPanel } from './ProcessPanel'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import type { ProcessSection as Section } from './process-sections'
import { sessionActivityState } from './inline-activity-state'
import { sessionToolTarget } from './message-timeline'

const INLINE_ACTIVITY_LIMIT = 3

export function ProcessSection({ section, memoryKey, running, showThinking, isLatest = false, workspacePath, revealTool, children }: {
  section: Section; memoryKey: string; running: boolean; showThinking: boolean
  isLatest?: boolean; workspacePath?: string | null
  revealTool?: { toolId: string; revision: number } | null; children: ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const id = useId()
  const [manual, setOpen] = useCollapseMemory(`work-process-section:${memoryKey}`)
  const collapsible = section.activityCount > INLINE_ACTIVITY_LIMIT
  const sectionTools = section.segments.flatMap(item =>
    item.kind === 'tool' ? [item.tool] : item.kind === 'tools' || item.kind === 'collaboration' ? item.tools : []
  )
  const activeTool = running
    ? sectionTools.findLast(tool => ['running', 'waiting'].includes(sessionActivityState(tool)))
    : undefined
  const inProgress = Boolean(activeTool)
  const sectionRunning = running && (inProgress || isLatest)
  const runningText = sectionRunning ? (() => {
    if (activeTool) {
      const action = toolDisplayName(activeTool.name)
      const target = sessionToolTarget(activeTool, workspacePath)
      return target ? `${action} ${target}` : action
    }
    const lastSegment = section.segments.at(-1)
    if (showThinking && lastSegment?.kind === 'thinking' && lastSegment.text.trim()) return '思考中…'
    return '处理中…'
  })() : ''
  // The fourth call folds even a live group. A short group with many file
  // changes still follows the latest stage unless the reader chose otherwise.
  const autoExpandChanges = section.toolCount <= INLINE_ACTIVITY_LIMIT && (isLatest || inProgress)
  const open = manual ?? (!collapsible || autoExpandChanges)
  const visible = section.toolCount > 0 || showThinking && section.thinkingCount > 0
  const consumedReveal = useRef<number | undefined>(undefined)
  const pendingJump = useRef<'first' | 'latest' | null>(null)
  const [jumpVersion, setJumpVersion] = useState(0)
  useLayoutEffect(() => {
    if (!revealTool || consumedReveal.current === revealTool.revision) return
    const ownsTarget = section.segments.some(item => item.kind === 'tool' ? item.tool.id === revealTool.toolId
      : item.kind === 'tools' || item.kind === 'collaboration' ? item.tools.some(tool => tool.id === revealTool.toolId) : false)
    if (!ownsTarget) return
    consumedReveal.current = revealTool.revision
    setOpen(true)
  }, [revealTool, section.segments, setOpen])
  useLayoutEffect(() => {
    const element = root.current
    const outer = element?.closest<HTMLElement>('.work-message__process-viewport')
    if (!element || !outer) return
    const jump = (direction: 'first' | 'latest'): void => {
      const sections = Array.from(outer.querySelectorAll<HTMLElement>('[data-process-section]'))
        .filter(candidate => candidate.closest('[data-process-scroll]') === outer)
      // Revealing reasoning must not hide the first/last tool stage behind a
      // reasoning-only prelude or epilogue when navigating execution steps.
      const toolSections = sections.filter(candidate => Number(candidate.dataset.toolCount) > 0)
      const targets = toolSections.length ? toolSections : sections
      if ((direction === 'first' ? targets[0] : targets.at(-1)) !== element) return
      pendingJump.current = direction
      setOpen(true)
      setJumpVersion(value => value + 1)
    }
    const first = (): void => jump('first')
    const latest = (): void => jump('latest')
    outer.addEventListener('work-process-first', first)
    outer.addEventListener('work-process-latest', latest)
    return () => {
      outer.removeEventListener('work-process-first', first)
      outer.removeEventListener('work-process-latest', latest)
    }
  }, [visible, setOpen])
  useLayoutEffect(() => {
    if (!open || !pendingJump.current) return
    root.current?.querySelector('[data-process-scroll]')?.dispatchEvent(new Event(`work-process-${pendingJump.current}`))
    pendingJump.current = null
  }, [open, jumpVersion])
  if (!visible) return null
  return <div ref={root} className="work-process-section" data-process-section={section.key}
    data-tool-count={section.toolCount} data-file-change-count={section.fileChangeCount} data-thinking-count={section.thinkingCount}>
    {collapsible ? <button type="button" className="work-process-section__toggle" aria-expanded={open} aria-controls={id}
      data-running={sectionRunning ? 'true' : undefined}
      aria-label={sectionRunning
        ? `${open ? '收起' : '展开'}阶段过程，正在运行：${runningText}`
        : `${open ? '收起' : '展开'}阶段过程，${section.toolCount} 次工具调用${section.fileChangeCount ? `，${section.fileChangeCount} 条文件变更` : ''}`}
      onClick={() => setOpen(!open)}>
      {sectionRunning ? <span className="work-process-section__dot" aria-hidden="true" /> : null}
      {sectionRunning ? (
        <span className="work-process-section__running" title={runningText}>{runningText}</span>
      ) : (
        <>
          {/* The parent bar already says “过程”; the stage row starts with its counts. */}
          <span className="work-process-section__count">工具调用 {section.toolCount}</span>
          {section.fileChangeCount ? <span className="work-process-section__count">文件变更 {section.fileChangeCount}</span> : null}
          {showThinking && section.thinkingCount ? <span className="work-process-section__count">思考 {section.thinkingCount} 段</span> : null}
        </>
      )}
      <Icon name="chevron-right" size={12} className="work-process-section__chevron" />
    </button> : null}
    {collapsible ? <MotionPresence show={open} className="work-process-section__disclosure" id={id}>
      <ProcessPanel nested memoryKey={`section:${memoryKey}`} running={running}>{children}</ProcessPanel>
    </MotionPresence> : <div className="work-process-section__content">{children}</div>}
  </div>
}
