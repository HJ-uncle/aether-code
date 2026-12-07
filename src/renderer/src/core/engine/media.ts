/**
 * Renderer client for session-scoped immutable media assets, durable media jobs,
 * executable media graphs, independent timeline state, and FFmpeg MP4 export.
 */
import type {
  EngineFileSaveResult,
  EngineRequestResult,
  FfmpegInstallProgress,
  FfmpegInstallResult,
  FfmpegPickDirectoryResult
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

export type MediaNodeKind = 'storyboard' | 'image' | 'video' | 'narration' | 'transcription' | 'film'
export type MediaPortDataType = 'text' | 'image' | 'video' | 'audio'

export interface MediaPortDef {
  name: string
  label: string
  direction: 'in' | 'out'
  dataType: MediaPortDataType
  multiple?: boolean
}

export const MEDIA_NODE_PORTS: Record<MediaNodeKind, readonly MediaPortDef[]> = {
  storyboard: [
    { name: 'storyboard_text', label: '分镜文本', direction: 'out', dataType: 'text' },
  ],
  image: [
    { name: 'prompt', label: '提示词', direction: 'in', dataType: 'text' },
    { name: 'base_image', label: '底图', direction: 'in', dataType: 'image' },
    { name: 'reference_images', label: '参考素材', direction: 'in', dataType: 'image', multiple: true },
    { name: 'still_frame', label: '静帧原图', direction: 'out', dataType: 'image' },
  ],
  video: [
    { name: 'prompt', label: '分镜文本', direction: 'in', dataType: 'text' },
    { name: 'first_frame', label: '首帧', direction: 'in', dataType: 'image' },
    { name: 'last_frame', label: '尾帧', direction: 'in', dataType: 'image' },
    { name: 'video_clip', label: '视频片段', direction: 'out', dataType: 'video' },
  ],
  narration: [
    { name: 'script', label: '旁白文本', direction: 'in', dataType: 'text' },
    { name: 'audio_track', label: '音轨', direction: 'out', dataType: 'audio' },
  ],
  transcription: [
    { name: 'audio_source', label: '待转写音频', direction: 'in', dataType: 'audio' },
    { name: 'transcript_text', label: '转写文本', direction: 'out', dataType: 'text' },
  ],
  film: [
    { name: 'video_clips', label: '视频片段', direction: 'in', dataType: 'video', multiple: true },
    { name: 'audio_tracks', label: '音轨', direction: 'in', dataType: 'audio', multiple: true },
    { name: 'final_film', label: '导出成片', direction: 'out', dataType: 'video' },
  ],
}

export interface MediaGraphNode {
  id: string
  kind: MediaNodeKind
  label: string
  modelRecordId?: string
  operation?: VideoOperation | AudioOperation
  text?: string
  structuredOutput?: StructuredStoryboardOutput
  outputText?: string
  outputSegments?: TranscriptSegment[]
  outputSubtitles?: string
  assetId?: string
  params?: Record<string, unknown>
  lastJobId?: string
  lastInputDigest?: string
  stale?: boolean
  status?: 'idle' | 'running' | 'succeeded' | 'failed' | 'needs_reconcile' | 'cancelled'
  errorMessage?: string
}

export interface MediaGraphEdge {
  id: string
  fromNodeId: string
  fromPort: string
  toNodeId: string
  toPort: string
}

export interface TimelineClipSlot {
  slotId: string
  nodeId?: string
  assetId: string
  trimStartMs?: number
  trimEndMs?: number
}

export interface TimelineAudioTrack {
  trackId: string
  nodeId?: string
  assetId: string
  role: 'narration' | 'bgm'
  offsetMs?: number
  volume?: number
  trimStartMs?: number
  trimEndMs?: number
}

export interface MediaTimelineState {
  width: number
  height: number
  fps: number
  includeClipAudio: boolean
  outputName?: string
  clips: TimelineClipSlot[]
  audioTracks: TimelineAudioTrack[]
}

export interface SessionMediaGraph {
  tenantId: string
  sessionId: string
  revision: number
  nodes: MediaGraphNode[]
  edges: MediaGraphEdge[]
  timeline: MediaTimelineState
  updatedAt: number
}

export type FfmpegResolutionSource = 'override' | 'env' | 'configured' | 'managed' | 'path' | 'discovered'

export interface FfmpegCapabilities {
  available: boolean
  ffmpegPath: string | null
  ffprobePath: string | null
  ffmpegVersion?: string
  source?: FfmpegResolutionSource
  videoEncoder?: 'libx264' | 'h264_mf' | null
  hasLibx264: boolean
  hasH264?: boolean
  hasAac: boolean
  hasMp4Muxer?: boolean
  missingReasons: string[]
}

export interface ExportJobRecord {
  exportId: string
  tenantId: string
  sessionId: string
  status: 'running' | 'succeeded' | 'failed'
  outputAssetId?: string
  errorCode?: string
  errorMessage?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

export interface ExecuteGraphNodeResult {
  graph: SessionMediaGraph
  executedNodeIds: string[]
  skippedNodeIds: string[]
  jobs: MediaJobRecord[]
  exportJob?: ExportJobRecord
  exportAsset?: MediaAssetRecord
}

export interface MediaCapabilities {
  multimodalCatalog: boolean
  mediaJobs: boolean
  mediaAssetsStream: boolean
  mediaGraph: boolean
  mediaExport: boolean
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
    return { multimodalCatalog: false, mediaJobs: false, mediaAssetsStream: false, mediaGraph: false, mediaExport: false }
  }
  return {
    multimodalCatalog: res.data.multimodalCatalog === true,
    mediaJobs: res.data.mediaJobs === true,
    mediaAssetsStream: res.data.mediaAssetsStream === true,
    mediaGraph: res.data.mediaGraph === true,
    mediaExport: res.data.mediaExport === true,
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

export async function getMediaGraph(sessionId: string): Promise<SessionMediaGraph> {
  const res = await request<SessionMediaGraph>({
    method: 'GET',
    path: `/media/graph?sessionId=${encodeURIComponent(sessionId)}`,
  })
  return unwrap(res, '未能读取画布执行图')
}

export async function saveMediaGraph(
  sessionId: string,
  payload: {
    expectedRevision?: number
    nodes: MediaGraphNode[]
    edges: MediaGraphEdge[]
    timeline?: Partial<MediaTimelineState>
  }
): Promise<SessionMediaGraph> {
  const res = await request<SessionMediaGraph>({
    method: 'PUT',
    path: '/media/graph',
    body: { sessionId, ...payload },
  })
  return unwrap(res, '未能保存画布执行图')
}

export async function executeMediaGraphNode(
  sessionId: string,
  targetNodeId: string,
  options: { force?: boolean; runKey?: string; waitForCompletion?: boolean } = {}
): Promise<ExecuteGraphNodeResult> {
  const res = await request<ExecuteGraphNodeResult>({
    method: 'POST',
    path: '/media/graph/execute',
    body: {
      sessionId,
      targetNodeId,
      force: options.force === true,
      runKey: options.runKey,
      waitForCompletion: options.waitForCompletion !== false,
    },
  })
  return unwrap(res, '执行画布节点失败')
}

export async function getMediaExportCapabilities(): Promise<FfmpegCapabilities> {
  const res = await request<FfmpegCapabilities>({
    method: 'GET',
    path: '/media/export/capabilities',
  })
  return unwrap(res, '未能检测 FFmpeg 合成能力')
}

export function installDesktopFfmpeg(): Promise<FfmpegInstallResult> {
  return window.aether.engine.installFfmpeg()
}

export function cancelDesktopFfmpegInstall(): Promise<{ cancelled: boolean }> {
  return window.aether.engine.cancelFfmpegInstall()
}

export function pickDesktopFfmpegDirectory(): Promise<FfmpegPickDirectoryResult> {
  return window.aether.engine.pickFfmpegDirectory()
}

export function subscribeFfmpegInstallProgress(
  listener: (progress: FfmpegInstallProgress) => void
): () => void {
  return window.aether.engine.onFfmpegInstallProgress(listener)
}

export async function listMediaExports(sessionId: string): Promise<ExportJobRecord[]> {
  const res = await request<ExportJobRecord[]>({
    method: 'GET',
    path: `/media/exports?sessionId=${encodeURIComponent(sessionId)}`,
  })
  return unwrap(res, '未能读取成片导出记录')
}

export async function exportMediaTimeline(
  sessionId: string,
  spec: MediaTimelineState
): Promise<{ job: ExportJobRecord; asset: MediaAssetRecord }> {
  const res = await request<{ job: ExportJobRecord; asset: MediaAssetRecord }>({
    method: 'POST',
    path: '/media/exports',
    body: { sessionId, spec },
  })
  return unwrap(res, '导出短片 MP4 失败')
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

/** Client-side compatibility helper for executable port connections (mirrors engine validator). */
export function canConnectMediaPorts(
  nodes: readonly MediaGraphNode[],
  edges: readonly MediaGraphEdge[],
  fromNodeId: string,
  fromPort: string,
  toNodeId: string,
  toPort: string
): { ok: true } | { ok: false; reason: string } {
  if (fromNodeId === toNodeId) return { ok: false, reason: '节点不能连接到自身。' }
  const fromNode = nodes.find(n => n.id === fromNodeId)
  const toNode = nodes.find(n => n.id === toNodeId)
  if (!fromNode || !toNode) return { ok: false, reason: '源节点或目标节点不存在。' }
  const outDef = MEDIA_NODE_PORTS[fromNode.kind].find(p => p.name === fromPort && p.direction === 'out')
  const inDef = MEDIA_NODE_PORTS[toNode.kind].find(p => p.name === toPort && p.direction === 'in')
  if (!outDef || !inDef) return { ok: false, reason: '所选端口方向无效。' }
  if (outDef.dataType !== inDef.dataType) return { ok: false, reason: `端口类型不匹配（${outDef.dataType} → ${inDef.dataType}）。` }
  if (edges.some(e => e.fromNodeId === fromNodeId && e.fromPort === fromPort && e.toNodeId === toNodeId && e.toPort === toPort)) {
    return { ok: false, reason: '这条执行连线已经存在。' }
  }
  if (!inDef.multiple && edges.some(e => e.toNodeId === toNodeId && e.toPort === toPort)) {
    return { ok: false, reason: `端口「${inDef.label}」只接受单条连线，请先移除旧连线。` }
  }
  // Cycle check via DFS from toNodeId -> fromNodeId
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    const list = adj.get(e.fromNodeId) ?? []
    list.push(e.toNodeId)
    adj.set(e.fromNodeId, list)
  }
  const visited = new Set<string>()
  const stack = [toNodeId]
  while (stack.length) {
    const cur = stack.pop()!
    if (cur === fromNodeId) return { ok: false, reason: '该连线会导致循环依赖。' }
    if (visited.has(cur)) continue
    visited.add(cur)
    for (const next of adj.get(cur) ?? []) stack.push(next)
  }
  return { ok: true }
}
