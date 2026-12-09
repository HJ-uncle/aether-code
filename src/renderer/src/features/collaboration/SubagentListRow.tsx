import { useEffect, useState, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import type { SessionSubagentGroup, sessionSubagentStats } from './subagents'
import { sessionSubagentTiming } from './subagent-timing'
import { sessionSubagentIcon } from './subagents'

interface SubagentListRowProps {
  group: SessionSubagentGroup
  stats: ReturnType<typeof sessionSubagentStats>
  now: number
  status: string
  task: string
  role: string | undefined
  tone: 'waiting' | 'active' | 'error' | 'complete'
  onOpen: () => void
  rowRef: (node: HTMLButtonElement | null) => void
  active?: boolean
}

export function SubagentListRow({ group, stats, now: settledAt, status, task, role, tone, onOpen, rowRef, active = true }: SubagentListRowProps): JSX.Element {
  const [now, setNow] = useState(settledAt)
  useEffect(() => {
    setNow(Date.now())
    if (!active || !group.active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [group, group.active, active])

  const timing = sessionSubagentTiming(group.latest, now)

  return <button ref={rowRef} type="button" className="work-subagents__row"
      data-child-session-id={group.childSessionId} data-agent-status={stats.status}
      data-model-id={stats.modelId || undefined} data-tool-count={stats.toolCount}
      data-active-tool-count={stats.activeToolCount} data-pending={stats.pending ? 'true' : 'false'}
      onClick={onOpen} aria-label={`查看 ${group.label} 子代理详情`} aria-description={`${status}。${timing.summary}。${task}`}>
      <span className="work-subagents__row-icon" aria-hidden="true"><Icon name={sessionSubagentIcon(group.latest)} size={16} /></span>
      <span className="work-subagents__row-content">
        <span className="work-subagents__row-heading">
          <strong>{group.label}</strong>
        </span>
        <span className="work-subagents__row-description">
          {role ? <span className="work-subagents__row-role">{role}</span> : null}
          {timing.timestamp ? <time className="work-subagents__row-time" dateTime={timing.timestamp.dateTime}>{timing.timestamp.text}</time> : null}
        </span>
      </span>
      <span className="work-subagents__row-metrics">
        <span className={`work-subagents__row-status work-subagents__row-status--${tone}`}>{status}</span>
        <span className="work-subagents__row-duration" data-duration-ms={timing.durationMs}>{timing.durationText}</span>
      </span>
      <span className="work-subagents__row-chevron" aria-hidden="true"><Icon name="chevron-right" size={12} /></span>
    </button>
}
