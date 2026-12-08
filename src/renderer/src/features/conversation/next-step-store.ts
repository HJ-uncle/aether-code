import { useSyncExternalStore } from 'react'
import { utilityChat } from '@renderer/core/engine/utility-chat'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { getModelState } from '@renderer/core/engine/model-store'
import { resolveUtilityChatModel } from '@renderer/core/engine/model-selection'
import type { EngineRequestInput } from '@shared/ipc'
import {
  buildNextStepUserPrompt,
  NEXT_STEP_SYSTEM_PROMPT,
  parseNextStepRecommendationsStrict,
  type NextStepRecommendation,
  type NextStepRecommendationContext
} from './next-step-recommendations'

export type NextStepRecommendationPhase = 'idle' | 'pending' | 'ready' | 'empty' | 'error'

export interface NextStepRecommendationSnapshot {
  phase: NextStepRecommendationPhase
  loadingVisible: boolean
  messageId: string | null
  answerKey: string | null
  items: readonly NextStepRecommendation[]
  notice: string
}

interface SessionRecommendationEntry {
  revision: number
  phase: NextStepRecommendationPhase
  loadingVisible: boolean
  messageId: string | null
  answerKey: string | null
  items: readonly NextStepRecommendation[]
  notice: string
  requestedAnchor: string | null
  invalidatedAnchor: string | null
  pendingTimer: ReturnType<typeof setTimeout> | null
  lastParams: RequestParams | null
  snapshot: NextStepRecommendationSnapshot
}

export interface RequestParams {
  context: NextStepRecommendationContext
  utilityModel?: string
  sessionModel?: string
  defaultModel?: string
  expectedEngine?: EngineRequestInput['expectedEngine']
}

export interface NextStepGenerator {
  (input: {
    model?: string
    systemPrompt: string
    userPrompt: string
    temperature: number
    maxTokens: number
    expectedEngine?: EngineRequestInput['expectedEngine']
  }): Promise<{ text: string }>
}

const LOADING_REVEAL_MS = 300
const EMPTY_NOTICE = '暂时没有下一步建议'
const FAILED_NOTICE = '下一步建议暂未生成'

const EMPTY_SNAPSHOT: NextStepRecommendationSnapshot = Object.freeze({
  phase: 'idle',
  loadingVisible: false,
  messageId: null,
  answerKey: null,
  items: Object.freeze([]),
  notice: ''
})

const entries = new Map<string, SessionRecommendationEntry>()
const inFlight = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()

let generator: NextStepGenerator = utilityChat

export function nextStepScopeKey(source: string, taskId: string, epoch = getEngineSource()): string {
  return `${epoch}:${source}:${taskId}`
}

function emit(): void {
  for (const listener of listeners) listener()
}

function refreshSnapshot(entry: SessionRecommendationEntry): void {
  entry.snapshot = Object.freeze({
    phase: entry.phase,
    loadingVisible: entry.loadingVisible,
    messageId: entry.messageId,
    answerKey: entry.answerKey,
    items: entry.items,
    notice: entry.notice
  })
}

function getOrCreateEntry(scopeKey: string): SessionRecommendationEntry {
  let entry = entries.get(scopeKey)
  if (!entry) {
    entry = {
      revision: 0,
      phase: 'idle',
      loadingVisible: false,
      messageId: null,
      answerKey: null,
      items: Object.freeze([]),
      notice: '',
      requestedAnchor: null,
      invalidatedAnchor: null,
      pendingTimer: null,
      lastParams: null,
      snapshot: EMPTY_SNAPSHOT
    }
    entries.set(scopeKey, entry)
  }
  return entry
}

function clearPendingTimer(entry: SessionRecommendationEntry): void {
  if (entry.pendingTimer !== null) {
    clearTimeout(entry.pendingTimer)
    entry.pendingTimer = null
  }
}

export function getNextStepSnapshot(scopeKey: string, messageId?: string | null): NextStepRecommendationSnapshot {
  const entry = entries.get(scopeKey)
  if (!entry) return EMPTY_SNAPSHOT
  if (messageId && entry.messageId !== messageId) return EMPTY_SNAPSHOT
  return entry.snapshot
}

export function subscribeNextStepRecommendations(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useNextStepRecommendations(scopeKey: string | null, messageId: string | null): NextStepRecommendationSnapshot {
  return useSyncExternalStore(
    subscribeNextStepRecommendations,
    () => (scopeKey && messageId ? getNextStepSnapshot(scopeKey, messageId) : EMPTY_SNAPSHOT),
    () => EMPTY_SNAPSHOT
  )
}

export function invalidateNextStepRecommendations(scopeKey: string, anchorKey?: string, options?: { resumePending?: boolean }): void {
  const existing = entries.get(scopeKey)
  if (!existing) {
    if (!anchorKey) return
    const created = getOrCreateEntry(scopeKey)
    created.invalidatedAnchor = anchorKey
    return
  }
  const rememberedAnchor = anchorKey ?? existing.answerKey ?? existing.requestedAnchor
  // A status refresh interrupts only an unfinished request. Settled results
  // belong to the completed reply, not to transient task/model status.
  if (options?.resumePending && existing.phase !== 'pending') return
  if (
    existing.phase === 'idle' &&
    !existing.loadingVisible &&
    existing.messageId === null &&
    existing.answerKey === null &&
    existing.items.length === 0 &&
    !existing.notice &&
    existing.requestedAnchor === null &&
    existing.lastParams === null &&
    !anchorKey
  ) {
    return
  }
  clearPendingTimer(existing)
  existing.revision += 1
  // A status pulse may resume an in-flight answer; an explicit new turn/edit
  // must not revive recommendations for the old answer.
  if (options?.resumePending) existing.invalidatedAnchor = null
  else if (rememberedAnchor) existing.invalidatedAnchor = rememberedAnchor
  existing.phase = 'idle'
  existing.loadingVisible = false
  existing.messageId = null
  existing.answerKey = null
  existing.items = Object.freeze([])
  existing.notice = ''
  existing.requestedAnchor = null
  existing.lastParams = null
  refreshSnapshot(existing)
  emit()
}

export function clearAllNextStepRecommendations(): void {
  for (const entry of entries.values()) clearPendingTimer(entry)
  entries.clear()
  inFlight.clear()
  emit()
}

subscribeEngineSource(() => {
  clearAllNextStepRecommendations()
})

export function requestNextStepRecommendations(
  scopeKey: string,
  params: RequestParams,
  options?: { forceRetry?: boolean }
): Promise<void> {
  const forceRetry = options?.forceRetry === true
  const entry = getOrCreateEntry(scopeKey)
  const { context } = params
  const { answerKey, messageId } = context

  if (!forceRetry) {
    if (entry.invalidatedAnchor === answerKey) return Promise.resolve()
    if (entry.answerKey === answerKey && (entry.phase === 'ready' || entry.phase === 'empty' || entry.phase === 'error')) {
      if (entry.messageId !== messageId) {
        entry.messageId = messageId
        entry.lastParams = params
        refreshSnapshot(entry)
        emit()
      }
      return Promise.resolve()
    }
    if (entry.requestedAnchor === answerKey) {
      if (entry.messageId !== messageId) {
        entry.messageId = messageId
        entry.lastParams = params
        refreshSnapshot(entry)
        emit()
      }
      const existing = inFlight.get(`${scopeKey}:${answerKey}`)
      if (existing) return existing
      return Promise.resolve()
    }
  } else {
    if (entry.invalidatedAnchor === answerKey) entry.invalidatedAnchor = null
  }

  clearPendingTimer(entry)
  const revision = entry.revision + 1
  entry.revision = revision
  entry.phase = 'pending'
  entry.loadingVisible = false
  entry.messageId = messageId
  entry.answerKey = answerKey
  entry.items = Object.freeze([])
  entry.notice = ''
  entry.requestedAnchor = answerKey
  entry.lastParams = params
  refreshSnapshot(entry)
  emit()

  entry.pendingTimer = setTimeout(() => {
    entry.pendingTimer = null
    if (entry.revision !== revision || entry.phase !== 'pending') return
    entry.loadingVisible = true
    refreshSnapshot(entry)
    emit()
  }, LOADING_REVEAL_MS)

  const flightKey = `${scopeKey}:${answerKey}`
  const run = (async () => {
    const requestEpoch = getEngineSource()
    const model = resolveUtilityChatModel(getModelState(), [
      params.utilityModel,
      params.sessionModel,
      params.defaultModel
    ])
    const userPrompt = buildNextStepUserPrompt({
      previousRounds: context.previousRounds,
      userPrompt: context.userPrompt,
      assistantResponse: context.assistantResponse
    })
    try {
      const response = await generator({
        model,
        systemPrompt: NEXT_STEP_SYSTEM_PROMPT,
        userPrompt,
        temperature: 0,
        maxTokens: 2048,
        expectedEngine: params.expectedEngine ?? getExpectedEngine()
      })
      const items = parseNextStepRecommendationsStrict(response.text)
      if (entries.get(scopeKey) !== entry || entry.revision !== revision || requestEpoch !== getEngineSource()) return
      clearPendingTimer(entry)
      entry.loadingVisible = false
      entry.items = Object.freeze(items)
      entry.phase = items.length > 0 ? 'ready' : 'empty'
      entry.notice = items.length > 0 ? '' : EMPTY_NOTICE
      refreshSnapshot(entry)
      emit()
    } catch (error) {
      console.warn('[next-step-recommendations] 生成失败:', {
        answerKey,
        message: error instanceof Error ? error.message : String(error)
      })
      if (entries.get(scopeKey) !== entry || entry.revision !== revision || requestEpoch !== getEngineSource()) return
      clearPendingTimer(entry)
      entry.loadingVisible = false
      entry.requestedAnchor = null
      entry.items = Object.freeze([])
      entry.phase = 'error'
      entry.notice = FAILED_NOTICE
      refreshSnapshot(entry)
      emit()
    }
  })()

  inFlight.set(flightKey, run)
  void run.finally(() => {
    if (inFlight.get(flightKey) === run) inFlight.delete(flightKey)
  })
  return run
}

export function retryNextStepRecommendations(scopeKey: string, messageId: string): Promise<void> {
  const entry = entries.get(scopeKey)
  if (!entry || entry.messageId !== messageId || entry.phase === 'pending' || !entry.lastParams) {
    return Promise.resolve()
  }
  return requestNextStepRecommendations(scopeKey, entry.lastParams, { forceRetry: true })
}

/** 仅供单测注入 mock 生成器，生产环境不调用。 */
export function setNextStepGeneratorForTest(next?: NextStepGenerator): void {
  generator = next ?? utilityChat
}
