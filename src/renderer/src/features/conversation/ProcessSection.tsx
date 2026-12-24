import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { useCollapseMemory } from './shared/useCollapseMemory'
import { ProcessPanel } from './ProcessPanel'
import { stageText, toolFeedback, type Stage } from './SessionRunFeedback'
import type { ProcessSection as Section } from './process-sections'
import { sessionActivityState } from './inline-activity-state'
import { SESSION_THINKING_LABEL } from './message-timeline'

export function ProcessSection({
  section, memoryKey, running, stage, thinking, showThinking, isLatest = false, workspacePath, revealTool,
  standalone = false, open: controlledOpen, onOpenChange, fileSummary, outcome, quietRunning = false, children
}: {
  section: Section; memoryKey: string; running: boolean; thinking: boolean; showThinking: boolean
  stage?: Stage; isLatest?: boolean; workspacePath?: string | null
  revealTool?: { toolId: string; revision: number } | null
  standalone?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void
  fileSummary?: ReactNode; outcome?: string; quietRunning?: boolean; children: ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const headerBar = useRef<HTMLDivElement>(null)
  const collapseAnchor = useRef<number | null>(null)
  const id = useId()
  const [manual, setManual] = useCollapseMemory(controlledOpen === undefined ? `work-process-section:${memoryKey}` : undefined)
  const open = controlledOpen ?? manual ?? false
  const setOpen = useCallback((next: boolean) => {
    if (onOpenChange) onOpenChange(next)
    else setManual(next)
  }, [onOpenChange, setManual])
  const collapsible = section.toolCount > 0
  // Older sections and child transcripts describe their own tools, never another run.
  const shared = isLatest ? stage : undefined
  const activeTool = running && !shared ? section.segments.flatMap(item =>
    item.kind === 'tool' ? [item.tool] : item.kind === 'tools' || item.kind === 'collaboration' ? item.tools : []
  ).findLast(tool => ['running', 'waiting'].includes(sessionActivityState(tool))) : undefined
  const sectionRunning = running && (Boolean(activeTool) || isLatest)
  const showRunningIndicator = sectionRunning && !(quietRunning && (!activeTool || activeTool.name === 'generate_image'))
  const runningText = shared ? stageText(shared) : activeTool ? stageText(toolFeedback(activeTool, workspacePath))
    : thinking ? SESSION_THINKING_LABEL : '处理中…'
  const visible = collapsible || showThinking && section.thinkingCount > 0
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
    if (standalone) return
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
  }, [standalone, visible, setOpen])
  useLayoutEffect(() => {
    if (!standalone || open || collapseAnchor.current === null) return
    const bar = headerBar.current, scroll = bar?.closest('.work-conversation__scroll')
    // Restore the collapsed header without moving the reader to an unrelated turn.
    if (bar && scroll) scroll.scrollTop += bar.getBoundingClientRect().top - collapseAnchor.current
    collapseAnchor.current = null
  }, [standalone, open])
  useLayoutEffect(() => {
    if (!open || !pendingJump.current) return
    const scroller = root.current?.querySelector<HTMLElement>('[data-process-scroll]')
    scroller?.dispatchEvent(new Event(`work-process-${pendingJump.current}`))
    if (standalone) scroller?.focus({ preventScroll: true })
    pendingJump.current = null
  }, [open, jumpVersion, standalone])
  const toggleSection = (): void => {
    if (standalone) {
      const bar = headerBar.current
      const scroll = bar?.closest('.work-conversation__scroll')
      if (open && bar && scroll && bar.parentElement!.getBoundingClientRect().top < scroll.getBoundingClientRect().top) {
        collapseAnchor.current = bar.getBoundingClientRect().top
      }
    }
    setOpen(!open)
  }
  const triggerJump = (direction: 'first' | 'latest'): void => {
    pendingJump.current = direction
    setJumpVersion(value => value + 1)
    if (!open) setOpen(true)
  }
  if (!visible) return null
  const toggleButton = collapsible ? <button type="button" className="work-process-section__toggle" aria-expanded={open} aria-controls={id}
      data-running={showRunningIndicator ? 'true' : undefined}
      aria-label={showRunningIndicator
        ? `${open ? '收起' : '展开'}阶段过程，正在运行：${runningText}`
        : `${open ? '收起' : '展开'}阶段过程，${section.toolCount} 次工具调用${section.fileChangeCount ? `，${section.fileChangeCount} 个文件变更` : ''}${standalone && !open && outcome ? `，${outcome}` : ''}`}
      onClick={toggleSection}>
      {showRunningIndicator ? (
        <>
          {shared?.phase === 'waiting' ? <Icon name={shared.icon} size={12} /> : <Spinner size={12} variant="bars" />}
          <span className="work-process-section__running" title={runningText} aria-hidden="true">{runningText}</span>
        </>
      ) : (
        <>
          <Icon name="chevron-right" size={12} className="work-process-section__chevron" />
          {/* The parent bar already says “过程”; the stage row starts with its counts. */}
          <span className="work-process-section__count">工具调用 {section.toolCount}</span>
          {section.fileChangeCount ? <span className="work-process-section__count">文件变更 {section.fileChangeCount}</span> : null}
          {showThinking && section.thinkingCount ? <span className="work-process-section__count">思考 {section.thinkingCount} 段</span> : null}
          {standalone && !open && outcome ? <span className="work-process-section__count">{outcome}</span> : null}
        </>
      )}
    </button> : null
  return <div ref={root} className={`work-process-section${standalone ? ' work-process-section--standalone' : ''}`} data-process-section={section.key}
    data-tool-count={section.toolCount} data-file-change-count={section.fileChangeCount} data-thinking-count={section.thinkingCount}>
    {standalone && collapsible ? (
      <div ref={headerBar} className="work-process-section__bar" data-expanded={open ? 'true' : undefined}>
        {fileSummary}
        {toggleButton}
        {open ? (
          <div className="work-message__process-navigation" role="group" aria-label="过程导航">
            {(['first', 'latest'] as const).map(direction => <button key={direction} type="button" className="work-message__process-jump"
              aria-label={direction === 'first' ? '查看最早步骤' : '查看最新步骤'} title={direction === 'first' ? '查看最早步骤' : '查看最新步骤'}
              onClick={() => triggerJump(direction)}><Icon name={direction === 'first' ? 'chevron-double-up' : 'chevron-double-down'} size={15} /></button>)}
          </div>
        ) : null}
      </div>
    ) : toggleButton}
    {collapsible ? <MotionPresence show={open} className="work-process-section__disclosure" id={id}>
      <ProcessPanel nested memoryKey={`section:${memoryKey}`} running={running}>{children}</ProcessPanel>
    </MotionPresence> : <div className="work-process-section__content">{children}</div>}
  </div>
}
