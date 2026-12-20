import { request } from './client'
import { serializeChatAttachments } from './chat-send-request'
import { isRemoteEngine } from './source'
import type { ChatAttachment } from './useChat'

export interface PendingSteer {
  clientMessageId: string
  sessionId: string
  runId?: string
  message: string
  attachments?: ChatAttachment[]
  createdAt: number
}

export type SendSteerResult =
  | { outcome: 'queued'; clientMessageId: string }
  | { outcome: 'not_active'; error: string }
  | { outcome: 'failed'; error: string }

const EMPTY_STEERS: readonly PendingSteer[] = []
const queueBySession = new Map<string, PendingSteer[]>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // Listener errors must not break queue notifications.
    }
  }
}

export function subscribeSteerQueue(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getPendingSteers(sessionId?: string | null): readonly PendingSteer[] {
  if (!sessionId) return EMPTY_STEERS
  return queueBySession.get(sessionId) ?? EMPTY_STEERS
}

export function acknowledgeSteer(sessionId: string, clientMessageId: string, runId?: string): void {
  const existing = queueBySession.get(sessionId)
  if (!existing?.length) return
  const next = existing.filter(item => item.clientMessageId !== clientMessageId || (runId && item.runId && item.runId !== runId))
  if (next.length === existing.length) return
  if (next.length === 0) queueBySession.delete(sessionId)
  else queueBySession.set(sessionId, next)
  notify()
}

export function clearSessionSteers(sessionId: string): void {
  if (!queueBySession.has(sessionId)) return
  queueBySession.delete(sessionId)
  notify()
}

export async function sendSteer(input: {
  sessionId: string
  runId?: string
  message: string
  attachments?: ChatAttachment[]
  toolProfile: 'code' | 'general'
}): Promise<SendSteerResult> {
  const clientMessageId = crypto.randomUUID()
  const entry: PendingSteer = {
    clientMessageId,
    sessionId: input.sessionId,
    ...(input.runId ? { runId: input.runId } : {}),
    message: input.message,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    createdAt: Date.now()
  }

  const existing = queueBySession.get(input.sessionId) ?? []
  queueBySession.set(input.sessionId, [...existing, entry])
  notify()

  try {
    const response = await request({
      method: 'POST',
      path: `/sessions/${encodeURIComponent(input.sessionId)}/steer`,
      toolProfile: input.toolProfile,
      body: {
        message: input.message,
        clientMessageId,
        ...(input.runId ? { expectedRunId: input.runId } : {}),
        ...(input.attachments?.length ? { attachments: serializeChatAttachments(input.attachments, isRemoteEngine()) } : {})
      }
    })

    if (response.ok) {
      return { outcome: 'queued', clientMessageId }
    }

    acknowledgeSteer(input.sessionId, clientMessageId)
    if (response.code === 404 || response.code === 409) {
      return { outcome: 'not_active', error: response.message || '当前任务已结束' }
    }
    return { outcome: 'failed', error: response.message || '补充发送失败' }
  } catch (error) {
    acknowledgeSteer(input.sessionId, clientMessageId)
    return {
      outcome: 'failed',
      error: error instanceof Error ? error.message : String(error || '补充发送失败')
    }
  }
}
