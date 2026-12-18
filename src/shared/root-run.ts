/** Paired engine root-run v1. Transport completion is independent of execution outcome. */
import { readDirectMedia } from './direct-media-contract'
import { readMediaTurnOverrides } from './media-turn-overrides-contract'

export type RootRunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface RootRunActivity {
  phase: 'executing' | 'waiting_children'
  groups: Array<{ id: string; label: string; state: 'waiting' | 'ready' | 'consumed' | 'blocked'; total: number; settled: number; failed: number }>
}

/** Match the engine's bounded progress contract; never turn malformed counts into progress. */
export function normalizeRootRunActivity(raw: unknown): RootRunActivity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as RootRunActivity
  if (!['executing', 'waiting_children'].includes(value.phase) || !Array.isArray(value.groups) || value.groups.length > 32) return undefined
  const ids = new Set<string>(), groups: RootRunActivity['groups'] = []
  for (const group of value.groups) {
    if (!group || typeof group.id !== 'string' || !group.id.trim() || group.id.length > 240 || ids.has(group.id)
      || typeof group.label !== 'string' || !group.label.trim() || group.label.length > 240
      || !['waiting', 'ready', 'consumed', 'blocked'].includes(group.state)
      || ![group.total, group.settled, group.failed].every(count => Number.isSafeInteger(count) && count >= 0)
      || group.total < 1 || group.settled > group.total || group.failed > group.settled) return undefined
    ids.add(group.id)
    groups.push({ id: group.id, label: group.label, state: group.state, total: group.total, settled: group.settled, failed: group.failed })
  }
  return value.phase === 'waiting_children' && !groups.length ? undefined : { phase: value.phase, groups }
}
export interface RootPending {
  requestId: string
  kind: 'ask' | 'permission'
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  pendingAction?: Record<string, unknown>
  description?: string
  question?: string
  options?: unknown[]
  status: 'pending' | 'answered'
  output?: string
  sourceChangeWait?: Record<string, unknown>
}
/** Only safe scalar composer settings are returned by the engine. */
export interface RootRunRequestConfig {
  /** Exact direct-media identity; never inferred from the current picker on replay. */
  directMedia?: import('./direct-media-contract').DirectMediaRequest
  mediaTurnOverrides?: import('./media-turn-overrides-contract').MediaTurnOverrides
  modelKind?: 'image'
  cronJobId?: string
  automationRunId?: string
  cronTimeoutSeconds?: number
  agentId?: string
  thinkingMode?: boolean | string
  subagentModel?: string
  utilityModel?: string
  imageGenerationModelRef?: string
  videoGenerationModelRef?: string
  audioTtsModelRef?: string
  audioTranscriptionModelRef?: string
  audioMusicModelRef?: string
  skills?: string[]
  mcpServers?: string[]
  knowledgeBases?: string[]
  toolkits?: string[]
  memoryScope?: 'off' | 'global' | 'session'
}

/** Keep absence distinct from false, empty strings and empty arrays. */
export function normalizeRootRunRequestConfig(raw: unknown): RootRunRequestConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>, config: RootRunRequestConfig = {}
  if (value.modelKind === 'image') config.modelKind = 'image'
  if (value.directMedia !== undefined) {
    try {
      const directMedia = readDirectMedia(value.directMedia)
      const incompatible = ['imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef', 'skills', 'mcpServers', 'knowledgeBases', 'toolkits', 'agentId', 'modelKind']
        .some(key => value[key] !== undefined)
      if (!incompatible) config.directMedia = directMedia
    } catch { /* Old history remains readable; a malformed newer route is never replayed. */ }
  }
  if (value.mediaTurnOverrides !== undefined) {
    try {
      const mediaTurnOverrides = readMediaTurnOverrides(value.mediaTurnOverrides)
      if (!config.directMedia && mediaTurnOverrides?.image) config.mediaTurnOverrides = mediaTurnOverrides
    } catch { /* A malformed newer route is never replayed with different defaults. */ }
  }
  for (const key of ['agentId', 'subagentModel', 'utilityModel', 'imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef', 'cronJobId', 'automationRunId'] as const) {
    if (typeof value[key] === 'string') config[key] = value[key]
  }
  for (const key of ['skills', 'mcpServers', 'knowledgeBases', 'toolkits'] as const) {
    const ids = value[key]
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) config[key] = [...ids]
  }
  const thinking = value.thinkingMode
  const timeout = value.cronTimeoutSeconds
  if (typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout > 0) config.cronTimeoutSeconds = timeout
  if (typeof thinking === 'boolean') config.thinkingMode = thinking
  else if (typeof thinking === 'string') {
    const trimmed = thinking.trim()
    if (trimmed.length >= 1 && trimmed.length <= 64 && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(trimmed)) {
      config.thinkingMode = trimmed
    }
  }
  const scope = value.memoryScope
  if (scope === 'off' || scope === 'global' || scope === 'session') config.memoryScope = scope
  return config
}

export interface RootRunCompaction {
  phase: 'running' | 'succeeded' | 'failed'
  startedAt: number
  finishedAt?: number
  beforeTokens?: number
  afterTokens?: number
  error?: string
}

/** Reject partial or malformed transport status instead of inventing progress. */
export function normalizeRootRunCompaction(raw: unknown): RootRunCompaction | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const phase = value.phase
  if ((phase !== 'running' && phase !== 'succeeded' && phase !== 'failed') ||
    typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt) || value.startedAt < 0) return undefined
  const state: RootRunCompaction = { phase, startedAt: value.startedAt }
  for (const key of ['finishedAt', 'beforeTokens', 'afterTokens'] as const) {
    const amount = value[key]
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) state[key] = amount
  }
  if (typeof value.error === 'string') state.error = value.error
  return state
}

export type ImageFrameState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
export interface ConfirmedImageInput {
  sourceImage?: { runId: string; assetId: string }
  sourceAttachment?: { messageId: string; attachmentId: string }
}
export interface ImageBatchFrame { index: number; prompt: string; state: ImageFrameState; useLastImage?: boolean; confirmedInputs?: ConfirmedImageInput[]; assetId?: string; error?: string }
export interface ImageBatch { frames: ImageBatchFrame[] }
export function normalizeImageBatch(raw: unknown, status: RootRunStatus): ImageBatch | undefined {
  if (!raw || typeof raw !== 'object' || !('frames' in raw) || !Array.isArray(raw.frames) || !raw.frames.length) return undefined
  const frames: ImageBatchFrame[] = []
  for (const f of raw.frames) {
    if (!f || f.index !== frames.length + 1 || typeof f.prompt !== 'string' || !f.prompt.trim() || f.prompt.length > 32000 ||
      !['queued','running','succeeded','failed','cancelled','skipped'].includes(f.state)) return undefined
    const ended = status !== 'running' && status !== 'waiting'
    const state: ImageFrameState = ended && f.state === 'queued' ? 'skipped' : ended && f.state === 'running' ? (status === 'cancelled' ? 'cancelled' : 'failed') : f.state
    const confirmedInputs = normalizeConfirmedInputs(f.confirmedInputs)
    frames.push({ index: f.index, prompt: f.prompt, state, ...(f.useLastImage === true ? { useLastImage: true } : {}),
      ...(confirmedInputs ? { confirmedInputs } : {}),
      ...(typeof f.assetId === 'string' && f.assetId.length <= 512 ? { assetId: f.assetId } : {}),
      ...(typeof f.error === 'string' ? { error: f.error.slice(0,1000) } : ended && f.state === 'running' ? { error: '任务已结束，未收到原图。' } : {}) })
  }
  return { frames }
}

import { isImageAssetLocator, isImageSourceAttachment } from './final-result'

function normalizeConfirmedInputs(raw: unknown): ConfirmedImageInput[] | undefined {
  if (!Array.isArray(raw) || raw.length > 4) return undefined
  const inputs: ConfirmedImageInput[] = []
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const input = value as ConfirmedImageInput
    if (isImageAssetLocator(input.sourceImage) && input.sourceAttachment === undefined) inputs.push({ sourceImage: { ...input.sourceImage } })
    else if (isImageSourceAttachment(input.sourceAttachment) && input.sourceImage === undefined) inputs.push({ sourceAttachment: { ...input.sourceAttachment } })
    else return undefined
  }
  return inputs
}

export interface RootRun {
  imageBatch?: ImageBatch
  schemaVersion: 1
  runId: string
  sessionId: string
  turnId: string
  userMessageId: string
  assistantMessageId: string
  /** Execution generation changes on continuation; transcript/run identity remains stable. */
  attemptId?: string
  continuationReceipt?: {
    protocolVersion: 1; rootRunId: string; turnId: string; sessionId: string
    requestKey: string; attemptId: string; previousAttemptId: string
    rootVersion: number; rootSequence: number; acceptedAt: number
    assistantIdentityKind: 'continuation-segment'; assistantAnchorId: string
    userMessageId: string; assistantMessageId: string
  }
  version: number
  seq: number
  status: RootRunStatus
  /** Unstarted siblings waiting for the current interaction batch; arguments stay private. */
  deferredToolCallIds?: string[]
  activity?: RootRunActivity
  modelId?: string
  actualModelId?: string
  requestConfig?: RootRunRequestConfig
  compaction?: RootRunCompaction
  workspacePaths?: string[]
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  error?: string | { message: string; code?: string }
  stopReason?: string
  pending: RootPending[]
}
