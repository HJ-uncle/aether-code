import { useSyncExternalStore } from 'react'
import { utilityChat } from '@renderer/core/engine/utility-chat'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { getModelState } from '@renderer/core/engine/model-store'
import { resolveUtilityChatModel } from '@renderer/core/engine/model-selection'
import type { EngineRequestInput, NextStepCacheItem, NextStepCacheReadResult, NextStepCacheTarget } from '@shared/ipc'
import {
  buildNextStepUserPrompt,
  NEXT_STEP_MANUAL_SYSTEM_PROMPT,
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

export interface NextStepCacheBridge {
  read(target: NextStepCacheTarget): Promise<NextStepCacheReadResult>
  write(target: NextStepCacheTarget, items: readonly NextStepCacheItem[]): Promise<void>
  invalidate(target: NextStepCacheTarget): Promise<void>
  deleteSession(engineScope: string, sessionId: string): Promise<void>
}

const LOADING_REVEAL_MS = 300
const EMPTY_NOTICE = '暂时没有下一步建议'
const MANUAL_EMPTY_NOTICE = '暂未生成合适建议，可重新生成'
const FAILED_NOTICE = '下一步建议暂未生成'
const MANUAL_FAILED_NOTICE = 'AI 建议生成失败'
const MANUAL_TEMPERATURE = 0.4

interface ManualRecommendationEntry {
  revision: number
  phase: NextStepRecommendationPhase
  loadingVisible: boolean
  messageId: string
  answerKey: string
  items: readonly NextStepRecommendation[]
  notice: string
  snapshot: NextStepRecommendationSnapshot
}

const EMPTY_SNAPSHOT: NextStepRecommendationSnapshot = Object.freeze({
  phase: 'idle',
  loadingVisible: false,
  messageId: null,
  answerKey: null,
  items: Object.freeze([]),
  notice: ''
})

const entries = new Map<string, SessionRecommendationEntry>()
const manualEntries = new Map<string, ManualRecommendationEntry>()
const manualInFlight = new Map<string, Promise<void>>()
const inFlight = new Map<string, Promise<void>>()
const hydrating = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()

let generator: NextStepGenerator = utilityChat
let testCacheBridge: NextStepCacheBridge | null | undefined

function getCacheBridge(): NextStepCacheBridge | null {
  if (testCacheBridge !== undefined) return testCacheBridge
  const bridge = (globalThis as { window?: { aether?: { nextStepCache?: NextStepCacheBridge } } }).window?.aether?.nextStepCache
  return bridge ?? null
}

const EMBEDDED_ENGINE_SCOPE = 'embedded'

/** 规范化持久化缓存的 engineScope；内置无账号引擎为空串时使用稳定非空标识。 */
export function nextStepEngineScope(source: string): string {
  return source || EMBEDDED_ENGINE_SCOPE
}

function parseScopeKey(scopeKey: string): { source: string; sessionId: string } | null {
  const first = scopeKey.indexOf(':')
  if (first < 0) return null
  const second = scopeKey.indexOf(':', first + 1)
  if (second < 0) return null
  const rawSource = scopeKey.slice(first + 1, second)
  const rawSessionId = scopeKey.slice(second + 1)
  if (!rawSessionId) return null
  try {
    const source = decodeURIComponent(rawSource)
    const sessionId = decodeURIComponent(rawSessionId)
    if (!sessionId) return null
    return { source, sessionId }
  } catch {
    return null
  }
}

function resolveCacheSession(scopeKey: string): { engineScope: string; sessionId: string } | null {
  const parsed = parseScopeKey(scopeKey)
  if (!parsed) return null
  return { engineScope: nextStepEngineScope(parsed.source), sessionId: parsed.sessionId }
}

function resolveCacheTarget(scopeKey: string, answerKey: string): NextStepCacheTarget | null {
  if (!answerKey) return null
  const session = resolveCacheSession(scopeKey)
  if (!session) return null
  return { ...session, answerKey }
}

export function nextStepScopeKey(source: string, taskId: string, epoch = getEngineSource()): string {
  return `${epoch}:${encodeURIComponent(source)}:${encodeURIComponent(taskId)}`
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
  else if (rememberedAnchor) {
    existing.invalidatedAnchor = rememberedAnchor
    const bridge = getCacheBridge()
    const target = resolveCacheTarget(scopeKey, rememberedAnchor)
    if (bridge && target) void bridge.invalidate(target).catch(() => undefined)
  }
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

function manualEntryKey(scopeKey: string, messageId: string): string {
  return `${scopeKey}\0${messageId}`
}

export function getManualNextStepSnapshot(scopeKey: string, messageId: string): NextStepRecommendationSnapshot {
  return manualEntries.get(manualEntryKey(scopeKey, messageId))?.snapshot ?? EMPTY_SNAPSHOT
}

export function useManualNextStepRecommendations(scopeKey: string | null, messageId: string | null): NextStepRecommendationSnapshot {
  return useSyncExternalStore(
    subscribeNextStepRecommendations,
    () => (scopeKey && messageId ? getManualNextStepSnapshot(scopeKey, messageId) : EMPTY_SNAPSHOT),
    () => EMPTY_SNAPSHOT
  )
}

export function deleteNextStepRecommendations(scopeKey: string): void {
  let changed = false
  const existing = entries.get(scopeKey)
  if (existing) {
    clearPendingTimer(existing)
    existing.revision += 1
    entries.delete(scopeKey)
    changed = true
  }
  const manualPrefix = `${scopeKey}\0`
  for (const [key, entry] of manualEntries) {
    if (key.startsWith(manualPrefix)) {
      entry.revision += 1
      manualEntries.delete(key)
      manualInFlight.delete(key)
      changed = true
    }
  }
  if (changed) emit()
  const bridge = getCacheBridge()
  const session = resolveCacheSession(scopeKey)
  if (bridge && session) void bridge.deleteSession(session.engineScope, session.sessionId).catch(() => undefined)
}

export function hydrateNextStepRecommendations(
  scopeKey: string,
  context: Pick<NextStepRecommendationContext, 'messageId' | 'answerKey'>
): Promise<void> {
  const bridge = getCacheBridge()
  const target = resolveCacheTarget(scopeKey, context.answerKey)
  if (!bridge || !target) return Promise.resolve()

  const existing = entries.get(scopeKey)
  if (existing) {
    if (existing.invalidatedAnchor === context.answerKey) return Promise.resolve()
    if (existing.answerKey === context.answerKey && existing.phase !== 'idle') return Promise.resolve()
    if (existing.requestedAnchor === context.answerKey) return Promise.resolve()
  }

  const hydrateKey = `${scopeKey}:${context.answerKey}`
  const pendingHydration = hydrating.get(hydrateKey)
  if (pendingHydration) return pendingHydration

  const requestEpoch = getEngineSource()
  const run = (async () => {
    try {
      const cached = await bridge.read(target)
      if (!cached.hit || requestEpoch !== getEngineSource()) return
      const current = entries.get(scopeKey)
      if (current && (current.phase !== 'idle' || current.requestedAnchor !== null || current.invalidatedAnchor === context.answerKey)) {
        return
      }
      const entry = current ?? getOrCreateEntry(scopeKey)
      if (cached.status === 'invalidated') {
        entry.invalidatedAnchor = context.answerKey
        return
      }
      entry.messageId = context.messageId
      entry.answerKey = context.answerKey
      entry.requestedAnchor = context.answerKey
      entry.loadingVisible = false
      entry.items = Object.freeze(cached.items)
      entry.phase = cached.items.length > 0 ? 'ready' : 'empty'
      entry.notice = cached.items.length > 0 ? '' : EMPTY_NOTICE
      refreshSnapshot(entry)
      emit()
    } catch {
      // 本地缓存读取失败不影响主流程
    }
  })()

  hydrating.set(hydrateKey, run)
  void run.finally(() => {
    if (hydrating.get(hydrateKey) === run) hydrating.delete(hydrateKey)
  })
  return run
}

export function clearAllNextStepRecommendations(): void {
  for (const entry of entries.values()) clearPendingTimer(entry)
  entries.clear()
  for (const entry of manualEntries.values()) entry.revision += 1
  manualEntries.clear()
  manualInFlight.clear()
  inFlight.clear()
  hydrating.clear()
  emit()
}

subscribeEngineSource(() => {
  clearAllNextStepRecommendations()
})

export function requestNextStepRecommendations(
  scopeKey: string,
  params: RequestParams,
  options?: { forceRetry?: boolean; manual?: boolean }
): Promise<void> {
  const forceRetry = options?.forceRetry === true
  const manual = options?.manual === true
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
      const bridge = getCacheBridge()
      const cacheTarget = resolveCacheTarget(scopeKey, answerKey)
      if (!forceRetry && bridge && cacheTarget) {
        const cached = await bridge.read(cacheTarget).catch((): NextStepCacheReadResult => ({ hit: false }))
        if (entries.get(scopeKey) !== entry || entry.revision !== revision || requestEpoch !== getEngineSource()) return
        if (cached.hit) {
          clearPendingTimer(entry)
          entry.loadingVisible = false
          if (cached.status === 'invalidated') {
            entry.invalidatedAnchor = answerKey
            entry.phase = 'idle'
            entry.messageId = null
            entry.answerKey = null
            entry.requestedAnchor = null
            entry.items = Object.freeze([])
            entry.notice = ''
          } else {
            entry.items = Object.freeze(cached.items)
            entry.phase = cached.items.length > 0 ? 'ready' : 'empty'
            entry.notice = cached.items.length > 0 ? '' : EMPTY_NOTICE
          }
          refreshSnapshot(entry)
          emit()
          return
        }
      }
      // Cache miss confirmed: reveal the loading indicator immediately instead of
      // leaving a blank 300ms gap before the generation request completes.
      clearPendingTimer(entry)
      if (!entry.loadingVisible) {
        entry.loadingVisible = true
        refreshSnapshot(entry)
        emit()
      }
      const response = await generator({
        model,
        systemPrompt: manual ? NEXT_STEP_MANUAL_SYSTEM_PROMPT : NEXT_STEP_SYSTEM_PROMPT,
        userPrompt,
        temperature: manual ? MANUAL_TEMPERATURE : 0,
        maxTokens: 2048,
        expectedEngine: params.expectedEngine ?? getExpectedEngine()
      })
      const items = parseNextStepRecommendationsStrict(response.text)
      if (entries.get(scopeKey) !== entry || entry.revision !== revision || requestEpoch !== getEngineSource()) return
      clearPendingTimer(entry)
      entry.loadingVisible = false
      entry.items = Object.freeze(items)
      entry.phase = items.length > 0 ? 'ready' : 'empty'
      entry.notice = items.length > 0 ? '' : (manual ? MANUAL_EMPTY_NOTICE : EMPTY_NOTICE)
      refreshSnapshot(entry)
      emit()
      if (bridge && cacheTarget) void bridge.write(cacheTarget, items).catch(() => undefined)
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
      entry.notice = manual ? MANUAL_FAILED_NOTICE : FAILED_NOTICE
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

function refreshManualSnapshot(entry: ManualRecommendationEntry): void {
  entry.snapshot = Object.freeze({
    phase: entry.phase,
    loadingVisible: entry.loadingVisible,
    messageId: entry.messageId,
    answerKey: entry.answerKey,
    items: entry.items,
    notice: entry.notice
  })
}

/** 针对任意已完成回复（含历史轮次）按需手动生成 AI 建议，不干扰最新轮次的自动建议条。 */
export function requestManualNextStepRecommendations(
  scopeKey: string,
  params: RequestParams,
  options?: { force?: boolean }
): Promise<void> {
  const force = options?.force === true
  const { context } = params
  const { messageId, answerKey } = context
  const key = manualEntryKey(scopeKey, messageId)
  const existing = manualEntries.get(key)

  if (!force && existing && existing.answerKey === answerKey) {
    if (existing.phase === 'pending') {
      return manualInFlight.get(key) ?? Promise.resolve()
    }
    if (existing.phase === 'ready' || existing.phase === 'empty') {
      return Promise.resolve()
    }
  }

  const entry: ManualRecommendationEntry = existing ?? {
    revision: 0,
    phase: 'idle',
    loadingVisible: true,
    messageId,
    answerKey,
    items: Object.freeze([]),
    notice: '',
    snapshot: EMPTY_SNAPSHOT
  }
  const revision = entry.revision + 1
  entry.revision = revision
  entry.phase = 'pending'
  entry.loadingVisible = true
  entry.messageId = messageId
  entry.answerKey = answerKey
  entry.items = Object.freeze([])
  entry.notice = ''
  refreshManualSnapshot(entry)
  manualEntries.set(key, entry)
  emit()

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
        systemPrompt: NEXT_STEP_MANUAL_SYSTEM_PROMPT,
        userPrompt,
        temperature: MANUAL_TEMPERATURE,
        maxTokens: 2048,
        expectedEngine: params.expectedEngine ?? getExpectedEngine()
      })
      const items = parseNextStepRecommendationsStrict(response.text)
      if (manualEntries.get(key) !== entry || entry.revision !== revision || requestEpoch !== getEngineSource()) return
      entry.loadingVisible = false
      entry.items = Object.freeze(items)
      entry.phase = items.length > 0 ? 'ready' : 'empty'
      entry.notice = items.length > 0 ? '' : MANUAL_EMPTY_NOTICE
      refreshManualSnapshot(entry)
      emit()
    } catch (error) {
      console.warn('[next-step-recommendations] 手动 AI 建议生成失败:', {
        answerKey,
        messageId,
        message: error instanceof Error ? error.message : String(error)
      })
      if (manualEntries.get(key) !== entry || entry.revision !== revision || requestEpoch !== getEngineSource()) return
      entry.loadingVisible = false
      entry.items = Object.freeze([])
      entry.phase = 'error'
      entry.notice = MANUAL_FAILED_NOTICE
      refreshManualSnapshot(entry)
      emit()
    }
  })()

  manualInFlight.set(key, run)
  void run.finally(() => {
    if (manualInFlight.get(key) === run) manualInFlight.delete(key)
  })
  return run
}

export function retryNextStepRecommendations(
  scopeKey: string,
  messageId: string,
  fallbackParams?: RequestParams
): Promise<void> {
  const entry = entries.get(scopeKey)
  if (!entry || entry.messageId !== messageId || entry.phase === 'pending') {
    return Promise.resolve()
  }
  const params = entry.lastParams ?? fallbackParams
  if (!params) return Promise.resolve()
  return requestNextStepRecommendations(scopeKey, params, { forceRetry: true })
}

/** 仅供单测注入 mock 生成器，生产环境不调用。 */
export function setNextStepGeneratorForTest(next?: NextStepGenerator): void {
  generator = next ?? utilityChat
}

/** 仅供单测注入 mock 持久化缓存桥接，生产环境不调用。 */
export function setNextStepCacheForTest(next?: NextStepCacheBridge | null): void {
  testCacheBridge = next
}
