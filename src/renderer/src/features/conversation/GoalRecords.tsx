import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import type { EngineFileChange } from '@shared/ipc'
import type { SubagentRun } from '@shared/subagent'
import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import { FileChangeRow } from '../artifacts/FileChangeRow'
import { Icon } from '@renderer/ui/icons'
import { ToolActivity as ToolActivityRow } from './ToolActivity'
import { getSubagentRuns, subscribeSubagents } from '@renderer/core/engine/subagent-store'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import { ownedArtifactChanges } from '../artifacts/session-artifacts'
import { sessionToolChanges } from './tool-presentation'

import { SessionSubagentCompactContext, SubagentCard } from '../collaboration/SubagentCard'

function GoalActivity({ scope, running, tool, run }: {
  scope: ActivityScope
  running: boolean
  tool?: ToolActivity
  run?: SubagentRun
}) {
  const fileContext = scope.fileContext ?? { sessionId: scope.sessionId }
  if (!tool) return null
  if (run) return <SessionSubagentCompactContext.Provider value>
    <SubagentCard tool={{ ...tool, subagent: run }} fileContext={fileContext} active={scope.active} />
  </SessionSubagentCompactContext.Provider>
  return <ToolActivityRow tool={tool} fileContext={fileContext} onOpenFile={scope.onOpenFile}
    onOpenChange={scope.onOpenChange} turnRunning={running} active={scope.active} readOnly={scope.readOnly} />
}

export interface ActivityScope {
  sessionId: string
  runId?: string
  turnId?: string
  tools: ToolActivity[]
  messages: ChatMessage[]
  renderPeer?: (message: ChatMessage) => ReactNode
  fileContext?: ComponentProps<typeof ToolActivityRow>['fileContext']
  onOpenFile?: (path: string, line?: number) => void
  onOpenChange?: (change: EngineFileChange) => void
  active?: boolean
  readOnly?: boolean
}

export const DEFAULT_VISIBLE_RECORDS = 12

const MEDIA_EXT = {
  image: /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i,
  video: /\.(mp4|webm|mov|mkv)$/i,
  audio: /\.(mp3|wav|ogg|m4a|aac|flac)$/i
}

export function fileMediaKind(line: string): 'image' | 'video' | 'audio' | 'file' {
  const clean = line.replace(/（已撤回）$/, '').trim()
  if (MEDIA_EXT.image.test(clean)) return 'image'
  if (MEDIA_EXT.video.test(clean)) return 'video'
  if (MEDIA_EXT.audio.test(clean)) return 'audio'
  return 'file'
}


const states: Record<string, string> = {
  done: '完成', succeeded: '完成', failed: '失败', error: '失败', cancelled: '取消', running: '进行中',
  waiting: '等待', interrupted: '中断', queued: '排队中', unknown: '未确认'
}

interface ChangeCacheEntry {
  data?: EngineFileChange[]
  promise?: Promise<EngineFileChange[]>
  error?: boolean
}

const MAX_CACHE_ENTRIES = 32
const changeCache = new Map<string, ChangeCacheEntry>()

export function resetGoalChangesCache(): void {
  changeCache.clear()
}

export function loadRunChanges(sessionId: string, runId: string, force = false): Promise<EngineFileChange[]> {
  const source = typeof getEngineSource === 'function' ? getEngineSource() : 'default'
  const key = `${source}:${sessionId}:${runId}`
  const existing = changeCache.get(key)
  if (!force) {
    if (existing?.promise) return existing.promise
    if (existing?.data) return Promise.resolve(existing.data)
  }
  if (changeCache.size >= MAX_CACHE_ENTRIES && !changeCache.has(key)) {
    const oldest = changeCache.keys().next().value
    if (oldest) changeCache.delete(oldest)
  }
  const entry: ChangeCacheEntry = existing ? { ...existing, error: false } : {}
  const promise = requestOrThrow<unknown>({
    method: 'GET',
    path: '/changes',
    query: { sessionId, initialDisplay: '1' },
    expectedEngine: getExpectedEngine()
  }).then(rows => {
    const filtered = ownedArtifactChanges(sessionId, rows).filter(row => row.runId === runId)
    changeCache.set(key, { data: filtered })
    return filtered
  }).catch(err => {
    const latest = changeCache.get(key)
    if (latest?.promise === promise) changeCache.set(key, { data: latest.data, error: true })
    throw err
  })
  entry.promise = promise
  changeCache.set(key, entry)
  return promise
}

function dispatchIds(tools: ToolActivity[]): Set<string> {
  const ids = new Set<string>()
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (tool.name.startsWith('subagent_') || tool.subagent || tool.subagentRef) ids.add(tool.id)
  }
  return ids
}

function relevantSubagents(runs: SubagentRun[], sessionId: string, dispatch: Set<string>, ids: Set<string>): SubagentRun[] {
  return runs.filter(run =>
    run.parentSessionId === sessionId &&
    dispatch.has(run.parentToolCallId) &&
    Boolean(run.planStepId && ids.has(run.planStepId))
  )
}

function subagentSignature(runs: SubagentRun[]): string {
  if (!runs.length) return ''
  return runs.map(run => `${run.runId}:${run.lastSeq}:${run.status}:${run.toolCalls.length}`).join('|')
}

export function goalRecords(ids: Set<string>, scope: ActivityScope, live: SubagentRun[], history: EngineFileChange[]) {
  const { sessionId, tools, messages, runId, turnId } = scope
  const children = new Map<string, SubagentRun>()
  const calls = new Map<string, string>()
  const files = new Map<string, string>()
  const dispatch = dispatchIds(tools)
  const belongs = (id?: string) => !!id && ids.has(id)
  function addChild(run: SubagentRun) {
    if (run.parentSessionId !== sessionId || !dispatch.has(run.parentToolCallId)) return
    const old = children.get(run.runId)
    if (!old || old.lastSeq < run.lastSeq) children.set(run.runId, run)
  }
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (tool.subagent) addChild(tool.subagent)
    if (belongs(tool.planStepId)) calls.set(tool.id, `${tool.name} · ${states[tool.state] ?? tool.state}`)
  }
  for (const run of live) addChild(run)
  const agents = [...children.values()].filter(run => belongs(run.planStepId))
  const childIds = new Set(agents.map(run => run.runId))
  const direct = new Set(calls.keys())
  for (const run of agents) calls.delete(run.parentToolCallId)
  function addFile(change: EngineFileChange, embedded?: string) {
    if (change.turnId && turnId && change.turnId !== turnId) return
    if (change.runId && runId && change.runId !== runId) return
    if (!embedded && (!runId || change.runId !== runId)) return
    if (embedded && change.toolCallId && change.toolCallId !== embedded) return
    const callId = change.toolCallId ?? embedded
    if (change.producerRunId && change.producerRunId !== runId) {
      if (!childIds.has(change.producerRunId)) return
    } else if (!callId || !direct.has(callId)) return
    files.set(change.id, `${change.kind === 'delete' ? '删除' : '写入'} · ${change.displayPath || change.path}${change.status === 'reverted' ? '（已撤回）' : ''}`)
  }
  for (const tool of tools) for (const change of sessionToolChanges(tool, sessionId)) addFile(change, tool.id)
  for (const change of history) addFile(change)
  return {
    子代理: agents.map(run => `${run.description || run.agentName || '子代理'} · ${states[run.status] ?? run.status}`),
    协作消息: messages.filter(message => {
      const origin = message.collaborationOrigin
      const id = message.planStepId ?? origin?.planStepId
      return id ? belongs(id) : !!origin?.senderInvocationRunId && childIds.has(origin.senderInvocationRunId)
    }).map(message => message.content),
    文件变更: [...files.values()],
    工具调用: [...calls.values()]
  }
}

function collectStructured(ids: Set<string>, scope: ActivityScope, live: SubagentRun[], history: EngineFileChange[]) {
  const { sessionId, tools, messages, runId, turnId } = scope
  const children = new Map<string, SubagentRun>()
  const toolItems = new Map<string, ToolActivity>()
  const files = new Map<string, EngineFileChange>()
  const dispatch = dispatchIds(tools)
  const belongs = (id?: string) => !!id && ids.has(id)
  function addChild(run: SubagentRun) {
    if (run.parentSessionId !== sessionId || !dispatch.has(run.parentToolCallId)) return
    const old = children.get(run.runId)
    if (!old || old.lastSeq < run.lastSeq) children.set(run.runId, run)
  }
  const dispatchToolById = new Map<string, ToolActivity>()
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (tool.name.startsWith('subagent_') || tool.subagent || tool.subagentRef) dispatchToolById.set(tool.id, tool)
    if (tool.subagent) addChild(tool.subagent)
    if (belongs(tool.planStepId)) toolItems.set(tool.id, tool)
  }
  for (const run of live) addChild(run)
  const agents = [...children.values()].filter(run => belongs(run.planStepId))
  const childIds = new Set(agents.map(run => run.runId))
  const direct = new Set(toolItems.keys())
  for (const run of agents) toolItems.delete(run.parentToolCallId)
  function addFile(change: EngineFileChange, embedded?: string) {
    if (change.turnId && turnId && change.turnId !== turnId) return
    if (change.runId && runId && change.runId !== runId) return
    if (!embedded && (!runId || change.runId !== runId)) return
    if (embedded && change.toolCallId && change.toolCallId !== embedded) return
    const callId = change.toolCallId ?? embedded
    if (change.producerRunId && change.producerRunId !== runId) {
      if (!childIds.has(change.producerRunId)) return
    } else if (!callId || !direct.has(callId)) return
    files.set(change.id, change)
  }
  for (const tool of tools) for (const change of sessionToolChanges(tool, sessionId)) addFile(change, tool.id)
  for (const change of history) addFile(change)

  const peers = messages.filter(message => {
    const origin = message.collaborationOrigin
    const id = message.planStepId ?? origin?.planStepId
    return id ? belongs(id) : !!origin?.senderInvocationRunId && childIds.has(origin.senderInvocationRunId)
  })
  const toolStateById = new Map<string, ToolActivity['state']>()
  for (const tool of toolItems.values()) toolStateById.set(tool.id, tool.state)
  return { agents, peers, files: [...files.values()], tools: [...toolItems.values()], dispatchToolById, toolStateById }
}

export const GoalRecords = memo(function GoalRecords({ scope, ids, running }: { scope: ActivityScope; ids: Set<string>; running: boolean }) {
  const { sessionId, runId, tools } = scope
  const dispatch = useMemo(() => dispatchIds(tools), [tools])
  const [live, setLive] = useState<SubagentRun[]>(() => relevantSubagents(getSubagentRuns(sessionId), sessionId, dispatch, ids))
  const sigRef = useRef(subagentSignature(live))
  const [history, setHistory] = useState<EngineFileChange[]>([])
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const prevRunningRef = useRef(running)

  useEffect(() => {
    const update = () => {
      const next = relevantSubagents(getSubagentRuns(sessionId), sessionId, dispatch, ids)
      const nextSig = subagentSignature(next)
      if (nextSig !== sigRef.current) {
        sigRef.current = nextSig
        setLive(next)
      }
    }
    update()
    return subscribeSubagents(update)
  }, [sessionId, dispatch, ids])

  useEffect(() => {
    const finishedNow = prevRunningRef.current && !running
    prevRunningRef.current = running
    if (!runId || !sessionId) return
    let current = true
    setError(false)
    loadRunChanges(sessionId, runId, finishedNow || retry > 0)
      .then(rows => { if (current) setHistory(rows) })
      .catch(() => { if (current) setError(true) })
    return () => { current = false }
  }, [sessionId, runId, running, retry])

  const structured = useMemo(() => collectStructured(ids, scope, live, history), [ids, scope, live, history])

  const [opened, setOpened] = useState<Record<string, boolean>>({})
  function section<T>(label: string, icon: ComponentProps<typeof Icon>['name'], rows: T[], render: (row: T) => ReactNode) {
    if (!rows.length) return null
    const all = expanded[label]
    const visible = all ? rows : rows.slice(0, DEFAULT_VISIBLE_RECORDS)
    return <details className="work-plan__record-section" onToggle={event => {
      const open = event.currentTarget.open
      setOpened(prev => ({ ...prev, [label]: open }))
    }}>
      <summary className="work-plan__record-summary">
        <Icon name={icon} size={14} /><span>{label} · {rows.length}</span>
        <Icon name="chevron-right" size={12} className="work-plan__arrow" />
      </summary>
      {opened[label] && <div className="work-plan__record-inner">
        {visible.map(render)}
        {rows.length > DEFAULT_VISIBLE_RECORDS && <button type="button" className="work-plan__records-more" aria-expanded={!!all}
          onClick={() => setExpanded(prev => ({ ...prev, [label]: !all }))}>
          {all ? '收起' : '展开其余 ' + (rows.length - visible.length) + ' 条'}
        </button>}
      </div>}
    </details>
  }
  return <div className="work-plan__records">
    {section('子代理调度', 'users', structured.agents, run => <GoalActivity key={run.runId} scope={scope} running={running} run={run} tool={structured.dispatchToolById.get(run.parentToolCallId)} />)}
    {section('协作消息', 'users', structured.peers, message => <div key={message.id}>{scope.renderPeer?.(message) ?? message.content}</div>)}
    {section('文件变更', 'file', structured.files, change => <div key={change.id} className="work-plan__file-row">
      <FileChangeRow change={change} state={(change.toolCallId && structured.toolStateById.get(change.toolCallId)) || 'done'} onOpenChange={scope.onOpenChange} />
      {change.status === 'reverted' && <small className="work-plan__file-reverted">已撤回</small>}
    </div>)}
    {section('工具调用', 'terminal', structured.tools, tool => <GoalActivity key={tool.id} scope={scope} running={running} tool={tool} />)}
    {error && <button type="button" className="work-plan__records-more" onClick={() => setRetry(n => n + 1)}>重新加载文件变更</button>}
  </div>
})
