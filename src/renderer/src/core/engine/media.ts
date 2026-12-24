/**
 * Renderer client for session-scoped immutable media assets and durable media jobs.
 */
import type {
  EngineFileSaveResult,
  EngineRequestResult
} from '@shared/ipc'
import type { AudioOperation, VideoOperation } from '@shared/model-kind'
import { request, upload } from './client'
import { getEngineSource, getExpectedEngine } from './source'

export type MediaAssetKind = 'image' | 'video' | 'audio'
export type MediaAssetRole = 'generated' | 'uploaded' | 'export' | 'imported'

export interface MediaAssetRecord {
  assetId: string
  tenantId: string
  sessionId: string
  kind: MediaAssetKind
  role: MediaAssetRole
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  durationMs?: number
  width?: number
  height?: number
  fps?: number
  hasAudio?: boolean
  sourceJobId?: string
  sourceNodeId?: string
  sourceResultRunId?: string
  sourceResultAssetId?: string
  metadata?: Record<string, unknown>
  createdAt: number
}

export type MediaJobStatus =
  | 'queued'
  | 'submitting'
  | 'polling'
  | 'downloading'
  | 'succeeded'
  | 'failed'
  | 'cancel_requested'
  | 'cancelled'
  | 'needs_reconcile'

export interface TranscriptSegment {
  id: number
  startSec: number
  endSec: number
  text: string
}

export interface StoryboardSceneItem {
  index: number
  title: string
  prompt: string
  narration?: string
  durationSec?: number
}

export interface StructuredStoryboardOutput {
  title?: string
  scenes: StoryboardSceneItem[]
}

export interface MediaJobInputBinding {
  port: 'first_frame' | 'last_frame' | 'audio_source'
  assetId: string
  sha256: string
  mimeType: string
  name: string
}

export interface FrozenMediaJobSnapshot {
  modelRecordId: string
  modelId: string
  provider: string
  modelUpdatedAt: number
  baseUrl: string
  protocol: string
  operation: VideoOperation | AudioOperation
  prompt?: string
  params: Record<string, unknown>
  inputs: MediaJobInputBinding[]
  graphRevision?: number
  nodeId?: string
}

export interface MediaJobRecord {
  jobId: string
  tenantId: string
  sessionId: string
  kind: 'video' | 'audio'
  operation: VideoOperation | AudioOperation
  status: MediaJobStatus
  idempotencyKey: string
  requestDigest: string
  snapshot?: FrozenMediaJobSnapshot
  upstream?: {
    requestId?: string
    providerStatus?: string
    lastUpstreamStatus?: string
    billingNote?: string
  }
  outputAssetId?: string
  outputAsset?: MediaAssetRecord
  outputText?: string
  outputSegments?: TranscriptSegment[]
  outputSubtitles?: string
  errorCode?: string
  errorMessage?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

export interface MediaCapabilities {
  multimodalCatalog: boolean
  mediaJobs: boolean
  mediaAssetsStream: boolean
}

function unwrap<T>(res: EngineRequestResult<T>, fallback: string): T {
  if (!res.ok || res.data === null || res.data === undefined) {
    throw new Error(res.message || fallback)
  }
  return res.data
}

export async function getMediaCapabilities(): Promise<MediaCapabilities> {
  const res = await request<Record<string, unknown>>({ method: 'GET', path: '/model-gateways/capabilities' })
  if (!res.ok || !res.data) {
    return { multimodalCatalog: false, mediaJobs: false, mediaAssetsStream: false }
  }
  return {
    multimodalCatalog: res.data.multimodalCatalog === true,
    mediaJobs: res.data.mediaJobs === true,
    mediaAssetsStream: res.data.mediaAssetsStream === true,
  }
}

export async function listMediaAssets(sessionId: string): Promise<MediaAssetRecord[]> {
  const res = await request<MediaAssetRecord[]>({
    method: 'GET',
    path: `/media/assets?sessionId=${encodeURIComponent(sessionId)}`,
  })
  return unwrap(res, '未能读取会话媒体资产')
}

export async function importResultAssetToMedia(
  sessionId: string,
  runId: string,
  assetId: string
): Promise<MediaAssetRecord> {
  const res = await request<MediaAssetRecord>({
    method: 'POST',
    path: '/media/assets/import-result',
    body: { sessionId, runId, assetId },
  })
  return unwrap(res, '未能导入会话原图到媒体库')
}

export async function uploadMediaAsset(
  sessionId: string,
  kind: MediaAssetKind,
  file: File,
  role: 'uploaded' | 'imported' = 'uploaded'
): Promise<MediaAssetRecord> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const res = await upload<MediaAssetRecord>({
    path: `/media/assets/upload?sessionId=${encodeURIComponent(sessionId)}&kind=${encodeURIComponent(kind)}&role=${encodeURIComponent(role)}&name=${encodeURIComponent(file.name)}`,
    fileName: file.name,
    type: file.type || undefined,
    data: bytes,
    fields: { sessionId, kind, role },
  })
  return unwrap(res, '未能上传媒体文件')
}

export async function submitMediaJob(input: {
  sessionId: string
  modelRecordId: string
  operation: VideoOperation | AudioOperation
  idempotencyKey: string
  prompt?: string
  inputs?: Array<{ port: 'first_frame' | 'last_frame' | 'audio_source'; assetId: string }>
  params?: Record<string, unknown>
}): Promise<MediaJobRecord> {
  const res = await request<MediaJobRecord>({
    method: 'POST',
    path: '/media/jobs',
    body: input
  })
  return unwrap(res, '未能提交媒体作业')
}

/**
 * Reuses the existing session media asset upload + audio-transcription media job routes
 * to transcribe recorded microphone audio into text without changing the engine API.
 */
export async function transcribeAudioViaMediaJob(input: {
  sessionId: string
  modelRecordId: string
  file: File
  signal?: AbortSignal
  pollIntervalMs?: number
  timeoutMs?: number
}): Promise<string> {
  const asset = await uploadMediaAsset(input.sessionId, 'audio', input.file, 'uploaded')
  if (input.signal?.aborted) throw new Error('语音转写已取消')
  let job = await submitMediaJob({
    sessionId: input.sessionId,
    modelRecordId: input.modelRecordId,
    operation: 'audio-transcription',
    idempotencyKey: `voice-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    inputs: [{ port: 'audio_source', assetId: asset.assetId }],
    params: {}
  })
  const deadline = Date.now() + (input.timeoutMs ?? 60_000)
  const interval = Math.max(200, input.pollIntervalMs ?? 600)
  while (job.status === 'queued' || job.status === 'submitting' || job.status === 'polling' || job.status === 'downloading') {
    if (input.signal?.aborted) {
      void cancelMediaJob(input.sessionId, job.jobId).catch(() => {})
      throw new Error('语音转写已取消')
    }
    if (Date.now() >= deadline) {
      throw new Error('语音转写超时，请稍后重试。')
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, interval)
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve()
      }
      input.signal?.addEventListener('abort', onAbort, { once: true })
    })
    if (input.signal?.aborted) {
      void cancelMediaJob(input.sessionId, job.jobId).catch(() => {})
      throw new Error('语音转写已取消')
    }
    job = await getMediaJob(input.sessionId, job.jobId)
  }
  if (job.status === 'succeeded') {
    return (job.outputText ?? '').trim()
  }
  throw new Error(job.errorMessage || '语音转写失败，请检查音频转写模型配置。')
}

export async function listMediaJobs(sessionId: string): Promise<MediaJobRecord[]> {
  const res = await request<MediaJobRecord[]>({
    method: 'GET',
    path: `/media/jobs?sessionId=${encodeURIComponent(sessionId)}`,
  })
  return unwrap(res, '未能读取媒体作业列表')
}

export async function getMediaJob(sessionId: string, jobId: string): Promise<MediaJobRecord> {
  const res = await request<MediaJobRecord>({
    method: 'GET',
    path: `/media/jobs/${encodeURIComponent(jobId)}?sessionId=${encodeURIComponent(sessionId)}`,
  })
  return unwrap(res, '未能读取媒体作业详情')
}

export async function cancelMediaJob(sessionId: string, jobId: string): Promise<MediaJobRecord> {
  const res = await request<MediaJobRecord>({
    method: 'POST',
    path: `/media/jobs/${encodeURIComponent(jobId)}/cancel`,
    body: { sessionId },
  })
  return unwrap(res, '未能取消媒体作业')
}

export async function reconcileMediaJob(
  sessionId: string,
  jobId: string,
  input: {
    action: 'resume_with_request_id' | 'mark_failed' | 'mark_cancelled'
    requestId?: string
    note?: string
  }
): Promise<MediaJobRecord> {
  const res = await request<MediaJobRecord>({
    method: 'POST',
    path: `/media/jobs/${encodeURIComponent(jobId)}/reconcile`,
    body: { sessionId, ...input },
  })
  return unwrap(res, '未能核对媒体作业状态')
}

/** Obtain a window- and engine-bound aether-media:// URL for HTTP Range streaming playback. */
export async function authorizeMediaStreamUrl(sessionId: string, assetId: string): Promise<string> {
  const expectedEngine = getExpectedEngine()
  const source = getEngineSource()
  const { url } = await window.aether.engine.authorizeMediaAsset({ expectedEngine, sessionId, assetId })
  if (source !== getEngineSource()) throw new Error('引擎连接已切换，请重新加载媒体')
  return url
}

/** Stream-save an immutable media asset directly to a user-selected local file with SHA-256 verification. */
export async function saveMediaAssetToFile(
  sessionId: string,
  asset: Pick<MediaAssetRecord, 'assetId' | 'name' | 'sha256'>
): Promise<EngineFileSaveResult> {
  return window.aether.engine.saveMediaAsset({
    expectedEngine: getExpectedEngine(),
    sessionId,
    assetId: asset.assetId,
    suggestedName: asset.name,
    expectedSha256: asset.sha256,
  })
}
