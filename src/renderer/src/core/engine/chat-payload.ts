import type { ChatSsePayload } from '@shared/ipc'
import type { ChatMessage, TimelineItem } from './useChat'
import { finishTool, normalizeTool } from './chat-history'
import { mergePending, normalizePending } from './pending'
import { retainConfirmedContext } from './context-input'
import { mergeFileChanges } from './tool-file-changes'
import { applyFinalResult } from './final-result'
function newId(): string { return globalThis.crypto.randomUUID() }

function appendTimeline(items: TimelineItem[], kind: 'thinking' | 'content', text: string): void {
  const last = items[items.length - 1]
  if (last && last.kind === kind) {
    // 浅拷贝的数组与上一帧共享条目对象：合并时必须换出新对象，不能原地改
    items[items.length - 1] = { kind, text: last.text + text }
  } else {
    items.push({ kind, text })
  }
}

export function reducePayload(message: ChatMessage, payload: ChatSsePayload,
  receipt?: { now: number; fallbackId: string }): ChatMessage {
  const attempt = payload.capacityRetry
  if (attempt === 0 || attempt === 1 || attempt === 2 || attempt === 3) {
    return { ...message, capacityRetry: attempt || undefined }
  }
  if (payload.finalResult) return applyFinalResult(message, payload.finalResult)
  const payloadError = (payload as { error?: unknown }).error
  if (typeof payloadError === 'string' && payloadError) {
    return {
      ...message,
      status: 'error',
      error: payloadError,
      endedAt: message.endedAt ?? (receipt?.now ?? Date.now())
    }
  }

  if (typeof payload.content === 'string') {
    const items = [...message.items]
    appendTimeline(items, 'content', payload.content)
    return { ...message, content: message.content + payload.content, items }
  }

  if (typeof payload.thinking === 'string') {
    const items = [...message.items]
    appendTimeline(items, 'thinking', payload.thinking)
    return { ...message, thinking: message.thinking + payload.thinking, items }
  }

  if (payload.usage && typeof payload.usage === 'object') {
    // Live usage is cumulative. A model-only frame must neither clear counters nor charge them again.
    const previous = message.usage && typeof message.usage === 'object' ? message.usage : {}
    const next = payload.usage as Record<string, unknown>
    const usage = { ...previous, ...next }
    const hasInput = typeof next.currentPromptTokens === 'number' || typeof next.promptTokens === 'number'
    const previousInput = typeof (previous as Record<string, unknown>).currentPromptTokens === 'number' ||
      typeof (previous as Record<string, unknown>).promptTokens === 'number'
    const contextModelId = typeof next.contextModelId === 'string' && next.contextModelId ? next.contextModelId
      : hasInput ? (typeof next.modelId === 'string' && next.modelId ? next.modelId : message.modelId)
        : message.contextModelId ?? (previousInput ? message.modelId : undefined)
    const contextUsageEstimated = hasInput
      ? (typeof next.contextUsageEstimated === 'boolean' ? next.contextUsageEstimated : undefined)
      : message.contextUsageEstimated ?? (typeof (previous as Record<string, unknown>).contextUsageEstimated === 'boolean'
        ? (previous as Record<string, unknown>).contextUsageEstimated as boolean : undefined)
    // A new input snapshot must not borrow another invocation's window. A
    // model-only frame carries no new input and leaves the last snapshot intact.
    if (hasInput) {
      if (typeof next.currentPromptTokens !== 'number') delete usage.currentPromptTokens
      if (typeof next.contextWindow !== 'number') delete usage.contextWindow
    }
    // Source belongs to the same input sample. Missing source on a new
    // invocation is unknown, and model-only announcements cannot relabel it.
    if (contextUsageEstimated === undefined) delete usage.contextUsageEstimated
    else usage.contextUsageEstimated = contextUsageEstimated
    if (hasInput) {
      // Older engines publish a start-frame input before their final billing frame.
      // An explicit new protocol flag wins; absence alone is never confirmation.
      const provisional = typeof next.contextUsageProvisional === 'boolean' ? next.contextUsageProvisional
        : contextUsageEstimated === false && next.currentPromptTokens !== undefined && next.promptTokens === undefined && next.totalTokens === undefined
      if (typeof next.contextUsageProvisional === 'boolean' || provisional) usage.contextUsageProvisional = provisional
      else delete usage.contextUsageProvisional
      if (typeof next.requestInputTokenEstimate === 'number' && Number.isFinite(next.requestInputTokenEstimate) && next.requestInputTokenEstimate >= 0) {
        usage.requestInputTokenEstimate = next.requestInputTokenEstimate
      } else if (contextUsageEstimated === true) {
        usage.requestInputTokenEstimate = next.currentPromptTokens
      } else if (!provisional) delete usage.requestInputTokenEstimate
      const confirmed = retainConfirmedContext(previous, { ...next, contextUsageProvisional: provisional }, { modelId: contextModelId, estimated: contextUsageEstimated })
      if (confirmed) usage.confirmedContext = confirmed
      else delete usage.confirmedContext
    }
    return { ...message, usage, contextModelId, contextUsageEstimated,
      modelId: typeof next.modelId === 'string' && next.modelId ? next.modelId : message.modelId }
  }

  // 交互帧优先于工具帧判断：授权场景会同时携带 toolStart/toolEnd，
  // 若先走工具分支就不会生成待应答项，UI 又会卡住
  const pending = normalizePending(payload)
  if (pending) {
    const existing = message.interactions ?? (message.pending ? [message.pending] : [])
    const existingIndex = existing.findIndex(item => item.toolCallId === pending.toolCallId)
    const previous = existingIndex >= 0 ? existing[existingIndex] : undefined
    const mergedBase = mergePending(previous, pending)
    const merged = {
      ...mergedBase,
      status: mergedBase.status ?? previous?.status ?? ('pending' as const),
      ...(previous?.runId && !mergedBase.runId ? { runId: previous.runId } : {}),
      ...(previous?.requestId && !mergedBase.requestId ? { requestId: previous.requestId } : {})
    }
    const interactions = existingIndex >= 0
      ? existing.map((item, index) => (index === existingIndex ? merged : item))
      : [...existing, merged]
    const nextPending = interactions.find(item => item.status !== 'answered') ?? merged
    const sameInteraction = existingIndex >= 0
    const items = [...message.items]
    if (!sameInteraction) items.push({ kind: 'interaction' })
    return {
      ...message,
      interactions,
      pending: nextPending,
      items,
      tools: message.tools.map(tool => tool.id === merged.toolCallId
        ? { ...tool, state: 'waiting' as const, hidden: tool.name === 'ask_user' ? true : tool.hidden } : tool),
      // 换了新的交互时清掉上一次的应答回显
      answered: sameInteraction ? message.answered : undefined
    }
  }

  const toolFrame = pickToolFrame(payload)

  // 文件改动帧：把改动记录挂到对应的工具条目上（write_file/delete_file 的 diff 卡片）
  const fileChange = payload.fileChange
  if (fileChange?.toolCallId) {
    const tools = [...message.tools]
    const index = tools.findIndex((tool) => tool.id === fileChange.toolCallId)
    if (index >= 0) {
      tools[index] = { ...tools[index], change: tools[index].change ?? fileChange,
        changes: mergeFileChanges(tools[index].change, tools[index].changes, fileChange) }
      return { ...message, tools }
    }
  }

  if (toolFrame) {
    const [kind, raw] = toolFrame
    const normalized = normalizeTool(raw)
    const tools = [...message.tools]
    const index = normalized.id ? tools.findIndex((tool) => tool.id === normalized.id) : -1
    // A fresh invocation can follow the durable answered run before that run
    // frame reaches the renderer. Restore its receipt without waiting for it.
    const invocation = { hidden: normalized.name === 'ask_user' ? true : undefined,
      planStepId: normalized.planStepId ?? tools[index]?.planStepId }

    if (kind === 'start') {
      const items = [...message.items]
      if (index >= 0) {
        const previous = tools[index]
        const metadata = { ...previous.metadata, ...normalized.metadata }
        // A resumed invocation reuses its original row, not its parked receipt.
        for (const key of ['deferred', 'notExecuted', 'notExecutedReason', 'waitingReason']) delete metadata[key]
        tools[index] = { ...previous, ...normalized, state: 'running', metadata,
          finishedAt: undefined, error: undefined, ...invocation }
      } else {
        const id = normalized.id || (receipt?.fallbackId ?? newId())
        tools.push({
          id,
          name: normalized.name || '未命名工具',
          args: normalized.args || '',
          result: '',
          state: 'running',
          startedAt: (receipt?.now ?? Date.now()),
          ...invocation
        })
        items.push({ kind: 'tool', id })
      }
      return { ...message, tools, items }
    }

    // args 帧可能先于 start 帧到达（引擎侧顺序不保证），此时先占位。
    // 引擎的 __tool_args__ 携带的是流式**增量片段**，必须追加：覆盖会让参数
    // 只剩最后一个片段（曾出现参数只显示一个 "}" 的卡片）。
    // 完整参数随后会由 __tool_start__/__tool_call__ 整串覆盖，不会重复累积。
    if (kind === 'args') {
      if (index >= 0) {
        tools[index] = { ...tools[index], planStepId: invocation.planStepId, args: `${tools[index].args}${normalized.args ?? ''}` }
        return { ...message, tools }
      }
      // args 先于 start：此刻就是该工具真实开始的时间点，占位工具同步进时间线
      const id = normalized.id || (receipt?.fallbackId ?? newId())
      tools.push({
        id,
        name: normalized.name || '未命名工具',
        args: normalized.args || '',
        result: '',
        state: 'running',
        startedAt: (receipt?.now ?? Date.now()),
        ...invocation
      })
      return { ...message, tools, items: [...message.items, { kind: 'tool', id }] }
    }

    // end / result
    if (index >= 0) {
      tools[index] = finishTool(tools[index], raw)
      return { ...message, tools }
    }
    // 只有孤立的 end/result 帧：此刻才知道这个工具存在，补进时间线末尾
    const id = normalized.id || (receipt?.fallbackId ?? newId())
    tools.push(finishTool({
      id,
      name: normalized.name || '未命名工具',
      args: normalized.args || '',
      result: normalized.result || '',
      state: 'unknown'
    }, raw))
    return { ...message, tools, items: [...message.items, { kind: 'tool', id }] }
  }

  return message
}

function pickToolFrame(payload: ChatSsePayload): ['start' | 'args' | 'end', unknown] | null {
  if (payload.toolStart) return ['start', payload.toolStart]
  if (payload.toolCall) return ['start', payload.toolCall]
  if (payload.toolArgs) return ['args', payload.toolArgs]
  if (payload.toolEnd) return ['end', payload.toolEnd]
  if (payload.toolResult) return ['end', payload.toolResult]
  return null
}
