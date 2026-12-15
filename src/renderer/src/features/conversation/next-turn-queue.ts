import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionQueueAction, SessionQueueDraft, SessionQueueRead } from '@shared/session-next-turn-api'
import type { NextTurnQueueEntry, NextTurnQueueState, QueueContinuationTarget } from '@shared/next-turn-queue'
import { assertQueueState, sameQueueScope } from '@shared/next-turn-queue-state'
import { assertEngineSource, getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import type { Mention } from './shared/mention-context'
import { mentionToken } from './shared/mention-context'
import { rootFollowupMessage } from './shared/root-followup'
import { CONTROLLER_MESSAGE_BYTES, type ControllerAttachment } from '@renderer/core/engine/collaboration-contract'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import type { RootRun } from '@shared/root-run'
import { resolveCatalogModel, type ModelCatalog } from '@renderer/core/engine/model-selection'

export interface QueuedRootFollowupContext {
  run?: Pick<RootRun, 'modelId' | 'actualModelId' | 'requestConfig'> & { agentId?: string | null }
  catalog?: ModelCatalog
  thinkingMode?: boolean | 'low' | 'medium' | 'high' | 'off' | 'max'
  memoryScope?: 'off' | 'session' | 'global'
  /** Undefined means the capability is still being probed; only false blocks attachments. */
  attachmentsSupported?: boolean
}

/** Queue receipts speak the wire vocabulary; the controller wants the queue card's view. */
export function queuedControllerAttachments(entry: NextTurnQueueEntry): ControllerAttachment[] {
  return queuedChatAttachments(entry).map(file => ({
    name: file.path, type: file.type,
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {}),
    displayName: file.name,
    size: file.size,
    ...(file.sourceImage ? { sourceImage: { runId: file.sourceImage.runId, assetId: file.sourceImage.assetId } } : {}),
    ...(file.sourceAttachment ? { sourceAttachment: { messageId: file.sourceAttachment.messageId, attachmentId: file.sourceAttachment.attachmentId } } : {})
  }))
}

export function queuedChatAttachments(entry: NextTurnQueueEntry): ChatAttachment[] {
  return entry.envelope.attachments.map(file => ({
    path: file.path, name: file.name, type: file.mime, size: file.bytes,
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {}),
    ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
    ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {})
  }))
}

/** Queue-only settings cannot be silently carried into the active root. */
export function queuedRootFollowupLimitation(entry: NextTurnQueueEntry, context: QueuedRootFollowupContext = {}): string {
  if (entry.phase !== 'pending') return '这条消息已经在发送或核对中。'
  if (entry.envelope.directMedia) return '直接媒体生成只能排到下一轮。'
  const envelope = entry.envelope, run = context.run, config = run?.requestConfig
  if (!envelope.draft.text.trim()) return '请先填写要补充的正文。'
  if (envelope.imageEditBase) return '带底图的消息请保留到下一轮发送。'
  if (envelope.attachments.length) {
    if (context.attachmentsSupported === false) return '当前引擎版本不支持立即补充附件，请保留到下一轮发送。'
    // Remote queue receipts carry an upload token, not a workspace-relative path
    // the controller can ask the engine to re-read.
    if (envelope.attachments.some(file => file.kind === 'remote-session')) return '远端附件请保留到下一轮发送。'
  }
  if (envelope.agent.collaborators.length || envelope.draft.mentions.some(item => item.source === 'agent') ||
    envelope.agent.primaryAgentId !== (config?.agentId ?? null)) return '带协作 Agent 的消息请保留到下一轮发送。'
  const sameIds = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean =>
    JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort())
  const resourceChanged = (['skills', 'mcpServers', 'knowledgeBases', 'toolkits'] as const).some(key => {
    const selection = envelope.resources[key], current = config?.[key]
    return selection ? selection.kind === 'inherit' ? current !== undefined
      : selection.kind === 'none' ? current !== undefined && current.length > 0
      : current === undefined || !sameIds(selection.ids, current) : false
  })
  if (envelope.draft.mentions.some(item => ['toolkit', 'skill', 'mcp', 'kb'].includes(item.source)) || resourceChanged) return '技能、MCP、知识库或工具包变更只能在下一轮生效。'
  const queuedModel = envelope.model.kind === 'explicit' ? envelope.model.modelId : envelope.model.observedModelId
  if (queuedModel !== undefined) {
    const resolved = context.catalog ? resolveCatalogModel(context.catalog, queuedModel).model : undefined
    const runningModel = run?.actualModelId ?? run?.modelId
    if ((resolved?.modelId ?? queuedModel) !== runningModel) return '独立选择模型的消息请保留到下一轮发送。'
  }
  for (const key of ['subagentModel', 'utilityModel', 'imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef'] as const) {
    if (envelope[key] !== config?.[key]) return '独立选择模型的消息请保留到下一轮发送。'
  }
  const thinking = envelope.thinking.kind === 'inherit' ? undefined : envelope.thinking.kind === 'effort' ? envelope.thinking.effort : envelope.thinking.kind === 'off' ? false : true
  const currentThinking = config?.thinkingMode ?? (context.thinkingMode === 'off' ? false : context.thinkingMode === 'max' ? 'high' : context.thinkingMode)
  if (thinking !== currentThinking) return '独立思考设置只能在下一轮生效。'
  if (envelope.memory.kind === 'override' && envelope.memory.scope !== (config?.memoryScope ?? context.memoryScope)) return '独立记忆设置只能在下一轮生效。'
  let message: string
  try { message = rootFollowupMessage(envelope.draft.text, envelope.draft.mentions, queuedChatAttachments(entry), false, context.attachmentsSupported) }
  catch (cause) { return cause instanceof Error ? cause.message : '这条消息不能立即补充。' }
  return new TextEncoder().encode(message).byteLength <= CONTROLLER_MESSAGE_BYTES ? '' : '正文转换后超过立即补充的长度限制，请缩短后再发送。'
}

/** Authored chips retain exact offsets; a pasted @ label never creates a collaborator. */
export function queuedDraft(text: string, mentions: readonly Mention[], revision: number): SessionQueueDraft['draft'] {
  let cursor = 0
  const captured = mentions.map(mention => {
    const token = mentionToken(mention), offset = mention.textOffset
    const textOffset = offset === undefined ? text.indexOf(token, cursor) : offset
    if (textOffset < cursor || textOffset < 0 || text.slice(textOffset, textOffset + token.length) !== token) throw new Error('引用位置已变化，请重新选择该引用')
    cursor = textOffset + token.length
    return { ...mention, textOffset }
  })
  return { text, mentions: captured, revision }
}

export function queuedDraftPreview({ text, mentions }: SessionQueueDraft['draft']): string {
  const parts: string[] = []
  let cursor = 0
  for (const mention of mentions) {
    const start = mention.textOffset
    if (start === undefined || !Number.isInteger(start) || start < cursor || !mention.displayText) continue
    const token = mentionToken(mention)
    if (!token || !text.startsWith(token, start)) continue
    parts.push(text.slice(cursor, start), mention.displayText)
    cursor = start + token.length
  }
  parts.push(text.slice(cursor))
  return parts.join('')
}

export function useSessionNextTurnQueue(taskId: string | null, source: number, ready: boolean) {
  const [read, setRead] = useState<SessionQueueRead | null>(null), [error, setError] = useState<string | null>(null), [saving, setSaving] = useState(false)
  const readOwner = useRef<{ taskId: string; source: number } | null>(null)
  const generation = useRef(0), currentScope = useRef({ taskId, source }), busy = useRef(false), revision = useRef(-1)
  currentScope.current = { taskId, source }
  const invoke = useCallback(async (action: SessionQueueAction): Promise<SessionQueueRead> => {
    if (!taskId) throw new Error('先开始一项任务，再排下一轮')
    assertEngineSource(source)
    const response = await window.aether.workQueue.invoke({ taskId, expectedEngine: getExpectedEngine(), action })
    assertEngineSource(source)
    // Build the Error in this realm so CAS/validation retry cleanup retains the exact code.
    if (!response.ok) throw Object.assign(new Error(response.message), { code: response.code })
    const result = response.value
    if (currentScope.current.taskId !== taskId || currentScope.current.source !== source) throw new Error('任务已切换，本次结果已保存在原任务中')
    assertQueueState(result.state, result.state.scope)
    if (result.state.scope.taskId !== taskId) throw new Error('队列回执属于另一个任务')
    if (result.state.revision >= revision.current) { revision.current = result.state.revision; readOwner.current = { taskId, source }; setRead(result); setError(null) }
    return result
  }, [source, taskId])
  const refresh = useCallback(async () => { try { await invoke({ kind: 'read' }) } catch (cause) {
    if (currentScope.current.taskId === taskId && currentScope.current.source === source) setError(cause instanceof Error ? cause.message : '无法读取队列')
  } }, [invoke, source, taskId])
  useEffect(() => {
    generation.current++; revision.current = -1; readOwner.current = null; setRead(null); setError(null); busy.current = false; setSaving(false)
    if (!ready || !taskId) return
    const epoch = generation.current
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let retries = 0
    const loadWithRetry = async () => {
      try {
        await invoke({ kind: 'read' })
      } catch (cause) {
        if (epoch !== generation.current || currentScope.current.taskId !== taskId || currentScope.current.source !== source) return
        setError(cause instanceof Error ? cause.message : '无法读取队列')
        if (retries < 3) {
          retries++
          retryTimer = setTimeout(() => { void loadWithRetry() }, 1500)
        }
      }
    }
    void loadWithRetry()
    const unsubscribe = window.aether.workQueue.onChanged(event => {
      if (epoch !== generation.current || event.scope.taskId !== taskId || source !== getEngineSource()) return
      const expected = getExpectedEngine(), endpoint = expected.mode === 'embedded' ? '' : expected.baseUrl.replace(/\/+$/, '')
      if (event.scope.source.mode !== expected.mode || event.scope.source.endpoint !== endpoint || event.scope.source.accountId !== (expected.accountId ?? null)) return
      void refresh()
    })
    return () => {
      if (retryTimer) clearTimeout(retryTimer)
      unsubscribe()
    }
  }, [source, taskId, ready, refresh])
  const commit = useCallback(async (action: SessionQueueAction | (() => Promise<SessionQueueRead>)) => {
    if (busy.current) throw new Error('正在保存队列，请稍候')
    const epoch = generation.current
    busy.current = true; setSaving(true)
    try { return await (typeof action === 'function' ? action() : invoke(action)) } catch (cause) {
      if (epoch === generation.current) setError(cause instanceof Error ? cause.message : '队列保存失败，草稿已保留')
      throw cause
    } finally { if (epoch === generation.current) { busy.current = false; setSaving(false) } }
  }, [invoke])
  const attempt = useRef<{ taskId: string; source: number; scope: NextTurnQueueState['scope']; id: string; operationId: string; expectedRevision: number; submission: SessionQueueDraft } | null>(null)
  const enqueue = async (submission: SessionQueueDraft) => {
    if (!taskId || !read) throw new Error(error || '队列尚未就绪，草稿已保留')
    const previous = attempt.current
    if (previous && previous.taskId === taskId && previous.source === source && JSON.stringify(previous.submission) !== JSON.stringify(submission))
      throw new Error('上次入队回执未确认，请先用原草稿重试核对，避免重复保存')
    const pending = previous && previous.taskId === taskId && previous.source === source ? previous : {
      taskId, source, scope: structuredClone(read.state.scope), id: crypto.randomUUID(), operationId: crypto.randomUUID(), expectedRevision: read.state.revision, submission: structuredClone(submission)
    }
    attempt.current = pending
    const epoch = generation.current
    try {
      const result = await commit(async () => {
        for (let rebases = 0; ; rebases++) {
          try {
            return await invoke({ kind: 'enqueue', expectedRevision: pending.expectedRevision, operationId: pending.operationId, id: pending.id, submission: pending.submission })
          } catch (cause) {
            // A typed CAS proves no commit happened. Appending the same draft may
            // follow background terminal transitions; edits/reorders cannot rebase.
            // Unknown responses retain the exact revision and identity for replay.
            if (!cause || typeof cause !== 'object' || !('code' in cause) || cause.code !== 'CAS') throw cause
            if (rebases >= 2) throw Object.assign(new Error('队列已更新，原稿已保留，请重试'), { code: 'CAS' })
            const latest = await invoke({ kind: 'read' })
            if (epoch !== generation.current || currentScope.current.taskId !== taskId || currentScope.current.source !== source)
              throw new Error('任务已切换，原稿已保留')
            if (!sameQueueScope(pending.scope, latest.state.scope)) throw new Error('队列所属会话已变化，原稿已保留')
            pending.expectedRevision = latest.state.revision
          }
        }
      })
      if (attempt.current === pending) attempt.current = null
      return result
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'code' in cause && ['INVALID', 'CAS', 'CAPACITY', 'CONFLICT', 'SCOPE'].includes(String(cause.code))) {
        if (attempt.current === pending) attempt.current = null
        await refresh()
        // Refresh the CAS baseline without silently dismissing the failed draft's feedback.
        if (currentScope.current.taskId === taskId && currentScope.current.source === source)
          setError(cause instanceof Error ? cause.message : '队列保存失败，草稿已保留')
      }
      throw cause
    }
  }
  const mutate = (operation: Extract<SessionQueueAction, { kind: 'mutate' }>['operation']) => {
    if (!read) return Promise.reject(new Error('队列尚未就绪'))
    return commit({ kind: 'mutate', expectedRevision: read.state.revision, operationId: crypto.randomUUID(), operation })
  }
  const editDraft = (id: string, entryRevision: number, draft: SessionQueueDraft['draft']) => {
    if (!read) return Promise.reject(new Error('队列尚未就绪'))
    return commit({ kind: 'edit-draft', expectedRevision: read.state.revision, operationId: crypto.randomUUID(), id, entryRevision, draft })
  }
  const restart = useCallback((target: QueueContinuationTarget) => commit({ kind: 'restart', target }), [commit])
  const assertIdle = useCallback(async (): Promise<void> => {
    if (busy.current || attempt.current) throw new Error('下一轮消息仍在发送或核对，请完成后再切换工作区。')
    await assertSessionNextTurnQueueIdle(taskId, source)
    if (busy.current || attempt.current) throw new Error('下一轮消息仍在发送或核对，请完成后再切换工作区。')
  }, [taskId, source])
  const currentRead = readOwner.current?.taskId === taskId && readOwner.current.source === source ? read : null
  return { state: currentRead?.state ?? null, error: error ?? currentRead?.dispatchError ?? null, reconcileState: currentRead?.reconcileState ?? null, saving, ready: Boolean(currentRead), assertIdle, enqueue, mutate, editDraft,
    restart,
    reconcile: (retryIfAbsent = false) => commit({ kind: 'reconcile', retryIfAbsent }), refresh,
    pendingCount: currentRead?.state.entries.filter(entry => entry.phase === 'pending' && !entry.envelope.recovery).length ?? 0 }
}
/** Reads any session's queue, not just the currently rendered conversation. */
export async function readSessionNextTurnQueue(taskId: string, source: number): Promise<NextTurnQueueState> {
  assertEngineSource(source)
  const response = await window.aether.workQueue.invoke({ taskId, expectedEngine: getExpectedEngine(), action: { kind: 'read' } })
  assertEngineSource(source)
  if (!response.ok) throw new Error(response.message || '无法读取下一轮消息队列。')
  assertQueueState(response.value.state, response.value.state.scope)
  if (response.value.state.scope.taskId !== taskId) throw new Error('队列回执属于另一个任务')
  return response.value.state
}

/** Reads any session's queue, not just the currently rendered conversation. */
export async function assertSessionNextTurnQueueIdle(taskId: string | null, source: number): Promise<void> {
  if (!taskId) return
  if ((await readSessionNextTurnQueue(taskId, source)).entries.some(entry => entry.phase !== 'terminal')) {
    throw new Error('请先处理或移除待发送、正在核对的下一轮消息，再切换工作区。')
  }
}

export type NextTurnQueue = ReturnType<typeof useSessionNextTurnQueue>
/** Entries that still own a turn, including accepted rows that have handed off to the conversation. */
export function activeQueueEntries(state: NextTurnQueueState | null) { return state?.entries.filter(entry => entry.phase !== 'terminal' && !entry.envelope.recovery) ?? [] }
/** Tray rows only; an accepted message already owns its turn in the conversation and leaves no duplicate row. */
export function visibleQueueEntries(state: NextTurnQueueState | null) { return activeQueueEntries(state).filter(entry => entry.phase !== 'accepted') }
