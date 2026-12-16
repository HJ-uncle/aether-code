import type { SubagentRun, SubagentRunStatus, SubagentToolCall, SubagentToolSummary } from '@shared/subagent'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { mergeSubagentRun, runToolState } from '@renderer/core/engine/subagent-state'
import { BUILTIN_AGENTS, builtinAgentName, type BuiltinAgentIconName } from '@shared/builtin-agents'
import { formatSessionElapsed } from '../conversation/elapsed'

export interface SessionSubagentGroup {
  key: string
  childSessionId: string
  label: string
  modelId: string
  active: boolean
  latest: ToolActivity
  tools: ToolActivity[]
}

/**
 * Bounded, display-only facts for a child row.  The list must stay cheap to
 * render while still showing the same useful context as Codex's agent list:
 * model, current status, latest tool and real work duration.  Counts are
 * derived from the server's summary watermark when available; we never infer
 * a missing count from a truncated v2 tool list.
 */
export interface SessionSubagentStats {
  runId?: string
  status: SubagentRunStatus | ToolActivity['state']
  modelId: string
  startedAt?: number
  updatedAt?: number
  finishedAt?: number
  durationMs?: number
  toolCount: number
  activeToolCount: number
  latestTool?: Pick<SubagentToolCall | SubagentToolSummary, 'name' | 'status'>
  pending: boolean
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function runToolCount(run: SubagentRun): number {
  if (run.schemaVersion === 2 && validTime(run.toolCount)) return run.toolCount
  return run.toolCalls.length
}

function runActiveToolCount(run: SubagentRun): number {
  if (run.schemaVersion === 2 && validTime(run.activeToolCount)) return run.activeToolCount
  return run.toolCalls.filter(tool => tool.status === 'running').length
}

function latestRunTool(run: SubagentRun): Pick<SubagentToolCall | SubagentToolSummary, 'name' | 'status'> | undefined {
  if (run.schemaVersion === 2 && run.latestActivity) return run.latestActivity
  return run.toolCalls[run.toolCalls.length - 1]
}

/**
 * Return row facts without sorting or mutating the durable group.  `now` is an
 * explicit argument so callers can tick active durations once per second and
 * pure tests can remain deterministic.
 */
export function sessionSubagentStats(group: SessionSubagentGroup, now = Date.now()): SessionSubagentStats {
  const run = group.tools.find(tool => tool.subagent)?.subagent
  // A continuation announcement can be visible for one refresh before the
  // engine publishes its new run snapshot. Treat that newest parent call as
  // the active item so the row does not briefly show the previous round's
  // completed duration or latest tool as if it were current.
  const pendingAnnouncement = !group.latest.subagent && (group.latest.state === 'running' || group.latest.state === 'waiting')
  const latest = run ?? group.latest.subagent
  const modelId = group.modelId || latest?.modelId || ''
  const status = latest?.status ?? group.latest.state
  const startedAt = pendingAnnouncement ? group.latest.startedAt : latest?.startedAt ?? group.latest.startedAt
  const updatedAt = pendingAnnouncement ? undefined : latest?.updatedAt
  const finishedAt = pendingAnnouncement ? undefined : latest?.finishedAt ?? group.latest.finishedAt
  const durationMs = pendingAnnouncement ? (validTime(startedAt) && validTime(now) ? Math.max(0, now - startedAt) : undefined) : group.active && validTime(startedAt) && validTime(now)
    ? Math.max(0, now - startedAt)
    : latest?.durationMs ?? (validTime(startedAt) && validTime(finishedAt) ? Math.max(0, finishedAt - startedAt) : undefined)
  const runs = group.tools.flatMap(tool => tool.subagent ? [tool.subagent] : [])
  const toolCount = runs.reduce((total, item) => total + runToolCount(item), 0)
  const activeToolCount = runs.reduce((total, item) => total + runActiveToolCount(item), 0)
  const latestTool = latest && !pendingAnnouncement ? latestRunTool(latest) : undefined
  return {
    runId: latest?.runId,
    status,
    modelId,
    startedAt,
    updatedAt,
    finishedAt,
    durationMs,
    toolCount,
    activeToolCount,
    latestTool,
    pending: latest?.status === 'queued' || pendingAnnouncement
  }
}

export function formatSessionSubagentDuration(durationMs: number | undefined): string | undefined {
  if (!validTime(durationMs)) return undefined
  return formatSessionElapsed(durationMs, true)
}

/**
 * The list ranks by the newest invocation, not by live activity updates.
 * `updatedAt` changes on every tool/status event and must never be used as
 * the list key: doing so makes rows jump while the user is reading them.
 * Use the latest durable invocation timestamp (start of the newest round)
 * so a newly started or resumed agent moves to the top once, then stays put
 * while it works. Callers without a timestamp fall back to insertion order.
 */
function subagentLatestRunAt(entries: readonly ToolActivity[]): number | undefined {
  let latest: number | undefined
  for (const tool of entries) {
    const candidate = tool.subagentRef?.identity.createdAt ?? tool.subagent?.createdAt ?? tool.startedAt
    if (typeof candidate !== 'number' || !Number.isFinite(candidate)) continue
    if (latest === undefined || candidate > latest) latest = candidate
  }
  return latest
}

function sessionSubagentArgs(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

/** Role identity, rather than a renamed display label, determines the agent symbol. */
export function sessionSubagentIcon(tool: ToolActivity): BuiltinAgentIconName | 'account-outline' {
  const role = tool.subagent?.continuation?.builtinRole ?? sessionSubagentArgs(tool.args).builtinRole
  return BUILTIN_AGENTS.find(agent => agent.role === role)?.icon ?? 'account-outline'
}

/** Keep the original invocation metadata while reconciling independently running children. */
export function sessionSubagentTools(sessionId: string, tools: ToolActivity[], runs: SubagentRun[]): ToolActivity[] {
  const result = new Map<string, ToolActivity>()
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (!['subagent', 'subagent_start', 'subagent_followup'].includes(tool.name) && !tool.subagent) continue
    if (tool.subagent && tool.subagent.parentSessionId !== sessionId) continue
    result.set(tool.subagent?.parentToolCallId || tool.subagentRef?.identity.parentToolCallId || tool.id, tool)
  }
  for (const incoming of runs) {
    if (incoming.parentSessionId !== sessionId) continue
    if (tools.some(tool => tool.subagentDeletion?.runId === incoming.runId &&
      tool.subagentDeletion.parentSessionId === incoming.parentSessionId &&
      tool.subagentDeletion.rootSessionId === incoming.rootSessionId &&
      tool.subagentDeletion.childSessionId === incoming.childSessionId &&
      tool.subagentDeletion.parentToolCallId === incoming.parentToolCallId)) continue
    const previous = result.get(incoming.parentToolCallId)
    if (previous?.subagentRef) continue
    const run = mergeSubagentRun(previous?.subagent, incoming)
    let args = previous?.args || JSON.stringify({ task: run.task, description: run.description, role: run.continuation?.role })
    // A legacy parent invocation can omit the role even though the authoritative
    // child run has it. Add only the missing display metadata, preserving the
    // original task and mention payload used by the engine.
    if (run.continuation?.role && args) {
      try {
        const parsed: unknown = JSON.parse(args)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !('role' in parsed))
          args = JSON.stringify({ ...(parsed as Record<string, unknown>), role: run.continuation.role })
      } catch { /* Keep non-JSON legacy args unchanged. */ }
    }
    result.set(run.parentToolCallId, {
      ...previous,
      id: run.parentToolCallId,
      name: 'subagent',
      args,
      result: run.resultSummary || run.partialOutput || previous?.result || '',
      state: runToolState(run),
      error: run.error?.message,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      subagent: run
    })
  }
  return [...result.values()]
}

export interface SessionSubagentCounts {
  running: number
  completed: number
  total: number
}

function isViewableSubagentTool(sessionId: string, tool: ToolActivity): boolean {
  const identity = tool.subagentRef?.identity ?? tool.subagent
  return identity?.parentSessionId === sessionId && Boolean(identity.runId && identity.childSessionId)
}

export function hasViewableSessionSubagents(sessionId: string, tools: ToolActivity[], runs: SubagentRun[]): boolean {
  return sessionSubagentTools(sessionId, tools, runs).some(tool => isViewableSubagentTool(sessionId, tool))
}

export function sessionSubagentCounts(sessionId: string, tools: ToolActivity[], runs: SubagentRun[]): SessionSubagentCounts {
  let running = 0
  let completed = 0
  for (const group of sessionSubagentGroups(sessionId, tools, runs)) {
    if (group.active) {
      running += 1
      continue
    }
    if (group.tools.some(tool => isViewableSubagentTool(sessionId, tool))) completed += 1
  }
  return { running, completed, total: running + completed }
}

export function formatSubagentCountSummary(counts: Pick<SessionSubagentCounts, 'running' | 'completed'>): string {
  return `${counts.running} 运行中 · ${counts.completed} 已完成`
}

/**
 * A child session is the durable identity of an @Agent mention.  Every resume
 * creates a new run, so the list must group runs by childSessionId instead of
 * presenting each round as a new agent.
 */
export function sessionSubagentGroups(sessionId: string, tools: ToolActivity[], runs: SubagentRun[]): SessionSubagentGroup[] {
  const grouped = new Map<string, ToolActivity[]>()
  const reconciled = sessionSubagentTools(sessionId, tools, runs)
  const knownRuns = new Map(reconciled.flatMap(tool => tool.subagent ? [[tool.subagent.runId, tool.subagent] as const] : []))
  for (const tool of reconciled) {
    const args = sessionSubagentArgs(tool.args)
    const pendingResume = typeof args.resumeRunId === 'string' ? knownRuns.get(args.resumeRunId) : undefined
    const childSessionId = tool.subagent?.childSessionId || tool.subagentRef?.identity.childSessionId || pendingResume?.childSessionId
    const key = childSessionId ? `child:${childSessionId}` : `legacy:${tool.id}`
    const bucket = grouped.get(key)
    if (bucket) bucket.push(tool)
    else grouped.set(key, [tool])
  }
  return [...grouped.entries()]
    .map(([key, entries], insertionOrder) => {
      const ordered = [...entries].sort((a, b) =>
        (b.subagentRef?.identity.createdAt ?? b.subagent?.createdAt ?? b.startedAt ?? (b.state === 'running' ? Number.MAX_SAFE_INTEGER : 0)) -
        (a.subagentRef?.identity.createdAt ?? a.subagent?.createdAt ?? a.startedAt ?? (a.state === 'running' ? Number.MAX_SAFE_INTEGER : 0)) ||
        (b.subagentRef?.identity.createdAt ?? b.subagent?.updatedAt ?? b.finishedAt ?? 0) - (a.subagentRef?.identity.createdAt ?? a.subagent?.updatedAt ?? a.finishedAt ?? 0))
      const latest = ordered[0]
      const run = ordered.find(tool => tool.subagent)?.subagent
      return {
        key,
        childSessionId: run?.childSessionId || latest.subagentRef?.identity.childSessionId || '',
        label: latest.subagentRef?.identity.agentName?.trim() || run?.agentName?.trim() || sessionSubagentName(latest),
        modelId: latest.subagentRef?.identity.modelId || run?.modelId || '',
        active: entries.some((tool) => !tool.subagentRef && (tool.subagent ? ['queued', 'running', 'cancelling'].includes(tool.subagent.status) : tool.state === 'running')),
        latest,
        tools: ordered,
        // Temporary metadata is stripped before returning so the public group
        // shape remains unchanged for callers and tests.
        order: subagentLatestRunAt(entries),
        insertionOrder
      }
    })
    .sort((a, b) => {
      // Newest run first: a newly started or resumed child leads the list,
      // while ongoing work keeps its position because order uses the round
      // start time rather than per-event updates.
      const at = a.order
      const bt = b.order
      if (at !== undefined || bt !== undefined) {
        if (at === undefined) return 1
        if (bt === undefined) return -1
        if (at !== bt) return bt - at
      } else {
        return b.insertionOrder - a.insertionOrder
      }
      const byKey = a.key.localeCompare(b.key)
      return byKey || b.insertionOrder - a.insertionOrder
    })
    .map(({ order: _order, insertionOrder: _insertionOrder, ...group }) => group)
}

/** A preparation announcement receives its durable child identity asynchronously. */
export function resolveSessionSubagentGroup(groups: SessionSubagentGroup[], selectedKey: string | null): SessionSubagentGroup | undefined {
  if (!selectedKey) return undefined
  const exact = groups.find(group => group.key === selectedKey)
  if (exact || !selectedKey.startsWith('legacy:')) return exact
  const parentToolCallId = selectedKey.slice('legacy:'.length)
  return groups.find(group => group.tools.some(tool => tool.id === parentToolCallId || tool.subagent?.parentToolCallId === parentToolCallId))
}

// Older histories sometimes put a serialized receipt or an exception in the title slot.
function cardLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : ''
  return /[\r\n{}]|^\[|```|__SUBAGENT_META__|^(?:\w*(?:error|exception)|直接汇报|子代理汇报|异常|错误)[:：\s]/i.test(label) ? '' : label
}

export function sessionSubagentName(tool: ToolActivity): string {
  const run = tool.subagent
  const agentName = cardLabel(run?.agentName) || cardLabel(tool.subagentRef?.identity.agentName)
  if (agentName) return agentName
  const args = sessionSubagentArgs(tool.args)
  const builtinRole = builtinAgentName(run?.continuation?.builtinRole ?? args.builtinRole)
  if (builtinRole) return cardLabel(run?.description) || builtinRole
  const role = run?.continuation?.role ? sessionSubagentRole(JSON.stringify({ role: run.continuation.role })) : sessionSubagentRole(tool.args)
  return (role !== '子代理' && cardLabel(role)) || cardLabel(run?.description) || cardLabel(args.description) || '协作代理'
}

export function buildSessionSubagentContinuation(run: SubagentRun, prompt: string): string {
  return `继续现有子代理，复用它的历史上下文。请调用 subagent 工具，参数如下；不要新建子代理，也不要在父任务代替执行。\n${JSON.stringify({ resumeRunId: run.runId, task: prompt.trim() })}`
}

export function sessionSubagentRole(args: string): string {
  try {
    const value: unknown = JSON.parse(args)
    if (!value || typeof value !== 'object') return '子代理'
    if ('builtinRole' in value) {
      const label = builtinAgentName(value.builtinRole)
      if (label) return label
    }
    if (!('role' in value)) return '子代理'
    const role = value.role
    if (role === 'implementer') return '开发实现'
    if (role === 'spec-reviewer') return '需求审查'
    if (role === 'code-quality-reviewer') return '代码审查'
    return typeof role === 'string' && role.trim() ? role : '子代理'
  } catch { return '子代理' }
}
