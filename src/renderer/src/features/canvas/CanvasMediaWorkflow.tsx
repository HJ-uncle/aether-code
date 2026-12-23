import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type JSX } from 'react'
import {
  isAudioTranscriptionModel,
  isAudioTtsModel,
  isChatModel,
  isImageModel,
  isVideoModel,
  type AudioMediaConfig,
  type VideoMediaConfig
} from '@shared/model-kind'
import { useApp } from '@renderer/core/app-context'
import {
  resolveAudioTranscriptionDelegate,
  resolveAudioTtsDelegate,
  resolveVideoDelegate
} from '@renderer/core/engine/image-delegate'
import { isSelectableModel } from '@renderer/core/engine/model-selection'
import { refreshModels, useModels } from '@renderer/core/engine/model-store'
import type { FfmpegInstallProgress } from '@shared/ipc'
import {
  MEDIA_NODE_PORTS,
  canConnectMediaPorts,
  cancelDesktopFfmpegInstall,
  cancelMediaJob,
  executeMediaGraphNode,
  exportMediaTimeline,
  getMediaCapabilities,
  getMediaExportCapabilities,
  getMediaGraph,
  importResultAssetToMedia,
  installDesktopFfmpeg,
  listMediaAssets,
  listMediaJobs,
  pickDesktopFfmpegDirectory,
  reconcileMediaJob,
  saveMediaGraph,
  subscribeFfmpegInstallProgress,
  uploadMediaAsset,
  type FfmpegCapabilities,
  type MediaAssetRecord,
  type MediaCapabilities,
  type MediaGraphEdge,
  type MediaGraphNode,
  type MediaJobRecord,
  type MediaNodeKind,
  type MediaTimelineState,
  type SessionMediaGraph,
  type TimelineAudioTrack,
  type TimelineClipSlot
} from '@renderer/core/engine/media'
import { getEngineSource, getEngineStorageKey, isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { MediaAssetPlayer } from '../artifacts/MediaAssetPlayer'
import type { CanvasImage } from './canvas-board'
import { WORKFLOW_NODE_KIND_LABELS, WorkflowNodeCard, parseAndValidateNodeExtra } from './WorkflowNodeCard'
import './canvas-media-workflow.css'

export interface CanvasMediaWorkflowProps {
  open?: boolean
  sessionId: string
  canvasImages: readonly CanvasImage[]
  pendingImport?: CanvasImage | null
  onConsumedImport?: () => void
  onClose: () => void
}

const WORKFLOW_TABS = ['graph', 'timeline', 'exports'] as const

const JOB_STATUS_LABELS: Record<MediaJobRecord['status'], string> = {
  queued: '排队中',
  submitting: '提交中',
  polling: '供应商处理中',
  downloading: '归档下载中',
  succeeded: '已完成',
  failed: '失败',
  cancel_requested: '已请求取消（等待供应商确认）',
  cancelled: '已停止',
  needs_reconcile: '待人工核对',
}

function getSystemFfmpegInstallGuide(platform: string): { label: string; instructions: string } {
  const name = platform.toLowerCase()
  if (name.startsWith('win')) {
    return {
      label: 'Windows',
      instructions: '由管理员将 FFmpeg 和 FFprobe 安装到所有用户可用的目录（例如 C:\\Program Files\\FFmpeg）。打开「编辑系统环境变量 → 环境变量」，把包含两个程序的 bin 目录新增到「系统变量」的 Path。若改了 Path 仍检测不到，重启 Aether 后再试。',
    }
  }
  if (name.startsWith('linux')) {
    return {
      label: 'Linux',
      instructions: '由管理员使用发行版的包管理器为系统安装 FFmpeg 和 FFprobe。Ubuntu / Debian 可在系统终端运行：sudo apt install ffmpeg。',
    }
  }
  if (name.startsWith('mac')) {
    return {
      label: 'macOS',
      instructions: '由管理员安装适合本机芯片（Apple Silicon 或 Intel）的 FFmpeg 和 FFprobe，放到所有用户可执行、仅管理员可写的目录，例如 /usr/local/bin。',
    }
  }
  return { label: '本机', instructions: '请管理员为所有用户安装 FFmpeg 和 FFprobe。' }
}

function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function emptyTimeline(): MediaTimelineState {
  return {
    width: 1280,
    height: 720,
    fps: 30,
    includeClipAudio: false,
    outputName: 'short-film.mp4',
    clips: [],
    audioTracks: [],
  }
}

function normalizedTimelineValue(field: 'width' | 'height' | 'fps', value: number): number {
  if (field === 'fps') return Math.min(60, Math.max(12, Math.round(value || 30)))
  const [fallback, max] = field === 'width' ? [1280, 1920] : [720, 1080]
  return Math.min(max, Math.max(160, Math.round((value || fallback) / 2) * 2))
}

function timelineTrimError(timeline: MediaTimelineState): string | undefined {
  const clip = timeline.clips.findIndex(item => item.trimEndMs !== undefined && item.trimEndMs <= (item.trimStartMs ?? 0))
  if (clip >= 0) return `镜头 #${clip + 1} 的出点必须大于入点。`
  const audio = timeline.audioTracks.findIndex(item => item.trimEndMs !== undefined && item.trimEndMs <= (item.trimStartMs ?? 0))
  if (audio >= 0) return `音轨 #${audio + 1} 的出点必须大于入点。`
  return undefined
}

function timelineSourceError(timeline: MediaTimelineState): string | undefined {
  const clip = timeline.clips.findIndex(item => !item.nodeId && !item.assetId)
  if (clip >= 0) return `请为镜头 #${clip + 1} 选择视频来源，或移除空槽位。`
  const audio = timeline.audioTracks.findIndex(item => !item.nodeId && !item.assetId)
  if (audio >= 0) return `请为音轨 #${audio + 1} 选择音频来源，或移除空音轨。`
  return undefined
}

function notifyMediaAssetsUpdated(sessionId: string): void {
  window.dispatchEvent(new CustomEvent('aether:media-assets-updated', { detail: { sessionId } }))
}

function clipDurationMs(clip: TimelineClipSlot, nodes: readonly MediaGraphNode[], assetMap: ReadonlyMap<string, MediaAssetRecord>): number {
  const start = Math.max(0, clip.trimStartMs ?? 0)
  const node = clip.nodeId ? nodes.find(n => n.id === clip.nodeId) : undefined
  const asset = assetMap.get(node?.assetId || clip.assetId)
  const end = Math.min(clip.trimEndMs ?? asset?.durationMs ?? start + 4000, asset?.durationMs ?? Infinity)
  return Math.max(0, end - start)
}

export function CanvasMediaWorkflow({
  open = true,
  sessionId,
  canvasImages,
  pendingImport,
  onConsumedImport,
  onClose
}: CanvasMediaWorkflowProps): JSX.Element {
  const { settings } = useApp()
  const storage = useSyncExternalStore(subscribeEngineSource, getEngineStorageKey)
  const positions = useMemo(() => new Map<string, number>(), [sessionId, storage])
  const { models, loaded: modelsLoaded } = useModels()
  const chatModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isChatModel(m)), [models])
  const imageModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isImageModel(m)), [models])
  const videoModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isVideoModel(m)), [models])
  const ttsModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isAudioTtsModel(m)), [models])
  const transcriptionModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isAudioTranscriptionModel(m)), [models])

  const [tab, setTab] = useState<(typeof WORKFLOW_TABS)[number]>('graph')
  const tabId = useId()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [graphSyncPending, setGraphSyncPending] = useState(false)
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null)
  const [busyJobId, setBusyJobId] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')
  const [caps, setCaps] = useState<MediaCapabilities | null>(null)
  const [ffmpeg, setFfmpeg] = useState<FfmpegCapabilities | null>(null)
  const [ffmpegInstalling, setFfmpegInstalling] = useState(false)
  const [ffmpegCancelling, setFfmpegCancelling] = useState(false)
  const [ffmpegChecking, setFfmpegChecking] = useState(false)
  const [ffmpegPicking, setFfmpegPicking] = useState(false)
  const [ffmpegProgress, setFfmpegProgress] = useState<FfmpegInstallProgress | null>(null)
  const [ffmpegProbeError, setFfmpegProbeError] = useState('')
  const [ffmpegActionError, setFfmpegActionError] = useState('')
  const ffmpegReadId = useRef(0)
  const ffmpegSetupBusy = ffmpegChecking || ffmpegPicking
  const canCancelFfmpeg = ffmpegInstalling && !ffmpegCancelling &&
    ffmpegProgress?.stage !== 'done' && ffmpegProgress?.stage !== 'cancelled' && ffmpegProgress?.stage !== 'error'
  const [graph, setGraph] = useState<SessionMediaGraph | null>(null)
  const [assets, setAssets] = useState<MediaAssetRecord[]>([])
  const [jobs, setJobs] = useState<MediaJobRecord[]>([])
  const [jobsError, setJobsError] = useState('')
  const [jobsRefreshing, setJobsRefreshing] = useState(false)
  const [reconcileInputs, setReconcileInputs] = useState<Record<string, string>>({})
  const [nodeExtraDrafts, setNodeExtraDrafts] = useState<Record<string, string>>({})
  const [nodeExtraErrors, setNodeExtraErrors] = useState<Record<string, string>>({})
  const draggedSlot = useRef<string | null>(null)
  const [dragOverClipIdx, setDragOverClipIdx] = useState<number | null>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const graphRef = useRef<SessionMediaGraph | null>(null)
  graphRef.current = graph
  const dirtyRef = useRef(false)
  const ffmpegRef = useRef<FfmpegCapabilities | null>(ffmpeg)
  ffmpegRef.current = ffmpeg
  const capsRef = useRef<MediaCapabilities | null>(caps)
  capsRef.current = caps
  const prevActiveJobsRef = useRef<readonly MediaJobRecord[]>([])
  const graphReadId = useRef(0)
  const jobRead = useRef<{ version: number; request: Promise<void> } | null>(null)
  const jobVersion = useRef(0)
  const editVersion = useRef(0)
  const extraDraftsRef = useRef(nodeExtraDrafts)
  const mountedRef = useRef(true)
  const wasOpenRef = useRef(open)
  const mutationBusy = saving || uploading || !!busyNodeId || !!busyJobId || exporting
  const mutationBusyRef = useRef(mutationBusy)
  mutationBusyRef.current = mutationBusy

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    return subscribeFfmpegInstallProgress((progress) => {
      if (!mountedRef.current) return
      setFfmpegProgress(progress)
    })
  }, [])

  const recheckFfmpegCapabilities = useCallback(async (showToast = false): Promise<FfmpegCapabilities | null> => {
    const source = getEngineSource(), request = ++ffmpegReadId.current
    const current = (): boolean => mountedRef.current && source === getEngineSource() && request === ffmpegReadId.current
    setFfmpegChecking(true)
    if (showToast) setFfmpegActionError('')
    try {
      const ff = await getMediaExportCapabilities()
      if (!current()) return null
      setFfmpeg(ff)
      setFfmpegProbeError('')
      if (showToast) {
        if (ff.available) toast.info(`FFmpeg 已就绪（编码器：${ff.videoEncoder || 'H.264'}）`)
        else toast.warning('仍未检测到可用的 FFmpeg。')
      }
      return ff
    } catch (err) {
      const msg = err instanceof Error ? err.message : '检测 FFmpeg 失败'
      if (current()) {
        setFfmpeg(null)
        setFfmpegProbeError(msg)
      }
      return null
    } finally {
      if (current()) setFfmpegChecking(false)
    }
  }, [])

  const handleInstallFfmpeg = useCallback(async (): Promise<void> => {
    if (ffmpegInstalling || ffmpegChecking || ffmpegPicking || isRemoteEngine()) return
    const source = getEngineSource()
    const current = (): boolean => mountedRef.current && source === getEngineSource()
    setFfmpegInstalling(true)
    setFfmpegActionError('')
    setFfmpegProgress({ stage: 'starting', message: '准备下载 FFmpeg（含 H.264 / AAC 编码器）…', percent: 0 })
    try {
      const res = await installDesktopFfmpeg()
      if (!current()) return
      if (res.ok) {
        const ff = await recheckFfmpegCapabilities()
        if (!current()) return
        if (ff?.available) toast.info(res.message || 'FFmpeg 安装完成，已可直接导出 MP4。')
        else setFfmpegActionError('已安装 FFmpeg，但当前引擎未能识别，请点击「重新检测」。')
      } else if (res.cancelled) {
        setFfmpegActionError('')
        toast.info('已取消 FFmpeg 安装。')
      } else {
        const message = res.message || '安装 FFmpeg 失败。'
        setFfmpegActionError(message)
        toast.warning(message)
      }
    } catch (err) {
      if (!current()) return
      const message = err instanceof Error ? err.message : '安装 FFmpeg 失败。'
      setFfmpegActionError(message)
      toast.warning(message)
    } finally {
      if (current()) {
        setFfmpegProgress(null)
        setFfmpegCancelling(false)
        setFfmpegInstalling(false)
      }
    }
  }, [ffmpegInstalling, ffmpegChecking, ffmpegPicking, recheckFfmpegCapabilities])

  const handleCancelFfmpegInstall = useCallback(async (): Promise<void> => {
    if (!canCancelFfmpeg) return
    const source = getEngineSource()
    setFfmpegCancelling(true)
    try {
      const result = await cancelDesktopFfmpegInstall()
      if (!result.cancelled && mountedRef.current && source === getEngineSource()) setFfmpegCancelling(false)
    } catch (err) {
      if (!mountedRef.current || source !== getEngineSource()) return
      const message = err instanceof Error ? err.message : '未能取消 FFmpeg 安装，请重试。'
      setFfmpegActionError(message)
      toast.warning(message)
      setFfmpegCancelling(false)
    }
  }, [canCancelFfmpeg])

  const handlePickFfmpegDirectory = useCallback(async (): Promise<void> => {
    if (ffmpegInstalling || ffmpegChecking || ffmpegPicking || isRemoteEngine()) return
    const source = getEngineSource()
    const current = (): boolean => mountedRef.current && source === getEngineSource()
    setFfmpegPicking(true)
    setFfmpegActionError('')
    try {
      const res = await pickDesktopFfmpegDirectory()
      if (!current()) return
      if (res.configured) {
        const ff = await recheckFfmpegCapabilities()
        if (!current()) return
        if (ff?.available) toast.info(res.message || '已配置本机 FFmpeg，可直接导出 MP4。')
        else setFfmpegActionError('已保存路径，但当前引擎未能通过检测，请点击「重新检测」。')
      } else if (!res.cancelled) {
        setFfmpegActionError(res.message)
      }
    } catch (err) {
      if (current()) setFfmpegActionError(err instanceof Error ? err.message : '选择 FFmpeg 目录失败。')
    } finally {
      if (current()) setFfmpegPicking(false)
    }
  }, [ffmpegChecking, ffmpegInstalling, ffmpegPicking, recheckFfmpegCapabilities])

  useEffect(() => {
    if (!modelsLoaded) void refreshModels()
  }, [modelsLoaded])

  // Edge builder state
  const [fromNodeId, setFromNodeId] = useState('')
  const [fromPort, setFromPort] = useState('')
  const [toNodeId, setToNodeId] = useState('')
  const [toPort, setToPort] = useState('')
  const bgmInputRef = useRef<HTMLInputElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const uploadTargetNodeId = useRef<string | null>(null)

  const assetMap = useMemo(() => new Map(assets.map(a => [a.assetId, a])), [assets])
  const exportAssets = useMemo(() => assets.filter(a => a.kind === 'video' && a.role === 'export'), [assets])
  const otherAssets = useMemo(() => assets.filter(a => a.role !== 'export'), [assets])
  const imageAssets = useMemo(() => assets.filter(a => a.kind === 'image'), [assets])
  const videoAssets = useMemo(() => assets.filter(a => a.kind === 'video'), [assets])
  const audioAssets = useMemo(() => assets.filter(a => a.kind === 'audio'), [assets])

  const activeJobs = useMemo(
    () => jobs.filter(j => j.status === 'queued' || j.status === 'submitting' || j.status === 'polling' || j.status === 'downloading' || j.status === 'cancel_requested'),
    [jobs],
  )
  const reconcileJobs = useMemo(
    () => jobs.filter(j => j.status === 'needs_reconcile'),
    [jobs],
  )

  const replaceGraph = useCallback((next: SessionMediaGraph): void => {
    graphRef.current = next
    dirtyRef.current = false
    extraDraftsRef.current = {}
    setGraph(next)
    setDirty(false)
    setGraphSyncPending(false)
    setNodeExtraDrafts({})
    setNodeExtraErrors({})
  }, [])

  const refreshJobs = useCallback((): Promise<void> => {
    const source = getEngineSource(), version = jobVersion.current
    if (jobRead.current?.version === version) return jobRead.current.request
    const current = (): boolean => mountedRef.current && source === getEngineSource() && version === jobVersion.current
    const request = listMediaJobs(sessionId).then(list => {
      if (!current()) return
      setJobs(list)
      setJobsError('')
    }).catch(err => {
      if (current()) setJobsError(err instanceof Error ? err.message : '未能读取媒体作业列表')
    }).finally(() => {
      if (jobRead.current?.request === request) jobRead.current = null
    })
    jobRead.current = { version, request }
    return request
  }, [sessionId])

  const focusWorkflowTabBeforeDisabling = (button: HTMLButtonElement): void => {
    if (document.activeElement === button) {
      drawerRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true })
    }
  }

  const refreshJobStatus = async (button: HTMLButtonElement): Promise<void> => {
    const source = getEngineSource()
    focusWorkflowTabBeforeDisabling(button)
    setJobsRefreshing(true)
    try {
      await refreshJobs()
    } finally {
      if (mountedRef.current && source === getEngineSource()) setJobsRefreshing(false)
    }
  }

  const refresh = useCallback(async (opts?: { silent?: boolean; discardDraft?: boolean }): Promise<void> => {
    const source = getEngineSource(), request = ++graphReadId.current, edits = editVersion.current
    const current = (): boolean => mountedRef.current && source === getEngineSource() && request === graphReadId.current
    if (!opts?.silent) { setLoading(true); setError('') }
    try {
      const capabilities = await getMediaCapabilities()
      if (!current()) return
      setCaps(capabilities)
      if (!capabilities.mediaGraph) return
      const [g, list] = await Promise.all([
        getMediaGraph(sessionId),
        listMediaAssets(sessionId),
        capabilities.mediaExport ? recheckFfmpegCapabilities() : Promise.resolve(),
        capabilities.mediaJobs ? refreshJobs() : Promise.resolve(),
      ])
      if (!current()) return
      if (editVersion.current === edits && (!dirtyRef.current || opts?.discardDraft) && !mutationBusyRef.current && g.revision >= (graphRef.current?.revision ?? 0)) replaceGraph(g)
      setAssets(previous => mutationBusyRef.current ? [...list, ...previous.filter(asset => !list.some(item => item.assetId === asset.assetId))] : list)
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : '读取短片工作流失败')
    } finally {
      if (current()) setLoading(false)
    }
  }, [replaceGraph, refreshJobs, recheckFfmpegCapabilities, sessionId])

  const reloadWorkflow = async (): Promise<void> => {
    if (mutationBusyRef.current) return
    const source = getEngineSource(), edits = editVersion.current
    const discardDraft = dirtyRef.current
    if (discardDraft && !await confirmDialog({
      title: '放弃未保存的工作流修改？',
      body: '重新读取将替换当前未保存的节点与时间线设置。取消可返回继续编辑。',
      confirmText: '放弃并刷新',
    })) return
    if (!mountedRef.current || source !== getEngineSource() || edits !== editVersion.current || mutationBusyRef.current) return
    await refresh({ discardDraft })
  }

  useEffect(() => { void refresh() }, [refresh])

  useEffect(() => {
    if (open && !wasOpenRef.current && !dirtyRef.current && !mutationBusyRef.current) void refresh({ silent: true })
    if (open) drawerRef.current?.focus({ preventScroll: true })
    else if (wasOpenRef.current) {
      for (const el of drawerRef.current?.querySelectorAll<HTMLMediaElement>('video, audio') ?? []) el.pause()
    }
    wasOpenRef.current = open
  }, [open, refresh])

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    draggedSlot.current = null
    setDragOverClipIdx(null)
  }, [tab])

  useEffect(() => {
    const current = new Set(activeJobs.map(job => job.jobId))
    const finished = prevActiveJobsRef.current.filter(job => !current.has(job.jobId))
    prevActiveJobsRef.current = activeJobs
    if (!finished.length) return
    if (finished.some(job => job.status === 'cancel_requested' && jobs.some(next => next.jobId === job.jobId && next.status === 'cancelled'))) {
      toast.info('作业已停止。')
    }
    setGraphSyncPending(true)
    const source = getEngineSource()
    void listMediaAssets(sessionId).then(list => {
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(previous => [...list, ...previous.filter(asset => !list.some(item => item.assetId === asset.assetId))])
      notifyMediaAssetsUpdated(sessionId)
    }).catch(() => undefined)
  }, [activeJobs, jobs, sessionId])

  useEffect(() => {
    if (open && graphSyncPending && !loading && !dirty && !mutationBusy) void refresh({ silent: true })
  }, [graphSyncPending, dirty, loading, mutationBusy, open, refresh])

  const hasActiveWork = activeJobs.length > 0 || busyNodeId !== null
  useEffect(() => {
    if (!open || !caps?.mediaJobs || !hasActiveWork) return
    const timer = window.setInterval(() => { void refreshJobs() }, 2500)
    return () => window.clearInterval(timer)
  }, [open, caps?.mediaJobs, hasActiveWork, refreshJobs])

  const resolveNodesWithExtraParams = useCallback((currentNodes: MediaGraphNode[]): MediaGraphNode[] | null => {
    const errors: Record<string, string> = {}
    const drafts = extraDraftsRef.current
    const resolved = currentNodes.map(node => {
      if (!(node.id in drafts)) return node
      const result = parseAndValidateNodeExtra(drafts[node.id])
      if (!result.ok) { errors[node.id] = result.error; return node }
      const params = { ...(node.params ?? {}) }
      if (result.value) params.extraParams = result.value
      else delete params.extraParams
      return { ...node, params: Object.keys(params).length ? params : undefined }
    })
    if (!Object.keys(errors).length) return resolved
    setNodeExtraErrors(errors)
    const message = Object.values(errors)[0]
    setError(message)
    toast.warning(message)
    return null
  }, [])

  const persistGraph = useCallback(async (
    nextNodes: MediaGraphNode[],
    nextEdges: MediaGraphEdge[],
    nextTimeline: MediaTimelineState,
    expectedRevision?: number
  ): Promise<SessionMediaGraph | null> => {
    const timelineError = timelineSourceError(nextTimeline) ?? timelineTrimError(nextTimeline)
    if (timelineError) {
      setError(timelineError)
      toast.warning(timelineError)
      return null
    }
    const resolved = resolveNodesWithExtraParams(nextNodes)
    if (!resolved) return null
    const source = getEngineSource()
    setSaving(true)
    setError('')
    try {
      const saved = await saveMediaGraph(sessionId, {
        expectedRevision: expectedRevision ?? graphRef.current?.revision,
        nodes: resolved,
        edges: nextEdges,
        timeline: {
          ...nextTimeline,
          width: normalizedTimelineValue('width', nextTimeline.width),
          height: normalizedTimelineValue('height', nextTimeline.height),
          fps: normalizedTimelineValue('fps', nextTimeline.fps),
        },
      })
      if (!mountedRef.current || source !== getEngineSource()) return null
      replaceGraph(saved)
      return saved
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存执行图失败'
      if (mountedRef.current && source === getEngineSource()) {
        setError(msg)
        toast.warning(msg)
      }
      return null
    } finally {
      if (mountedRef.current && source === getEngineSource()) setSaving(false)
    }
  }, [replaceGraph, resolveNodesWithExtraParams, sessionId])

  // Import a canvas image node into the media workflow when triggered from the canvas context menu
  useEffect(() => {
    if (!pendingImport || !graph || !caps?.mediaGraph || mutationBusy) return
    const item = pendingImport.result.items[0]
    const source = getEngineSource()
    onConsumedImport?.()
    setTab('graph')
    setUploading(true)
    void (async () => {
      try {
        const imported = await importResultAssetToMedia(sessionId, pendingImport.result.runId, item.assetId)
        if (!mountedRef.current || source !== getEngineSource()) return
        setAssets(prev => prev.some(a => a.assetId === imported.assetId) ? prev : [imported, ...prev])
        const latest = graphRef.current
        if (!latest) return
        const node: MediaGraphNode = {
          id: nextId('img'),
          kind: 'image',
          label: `静帧 ${latest.nodes.filter(n => n.kind === 'image').length + 1}`,
          assetId: imported.assetId,
          status: 'succeeded',
        }
        const saved = await persistGraph([...latest.nodes, node], latest.edges, latest.timeline, latest.revision)
        if (saved) toast.info(`已导入「${item.name}」为静帧节点`)
      } catch (err) {
        if (mountedRef.current && source === getEngineSource()) {
          toast.warning(err instanceof Error ? err.message : '未能导入原图到短片工作流')
        }
      } finally {
        if (mountedRef.current && source === getEngineSource()) setUploading(false)
      }
    })()
  }, [pendingImport, graph, caps?.mediaGraph, mutationBusy, sessionId, onConsumedImport, persistGraph])

  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  const timeline = graph?.timeline ?? emptyTimeline()

  const addNode = async (kind: MediaNodeKind): Promise<void> => {
    if (!graph || mutationBusy) return
    const count = nodes.filter(n => n.kind === kind).length + 1
    const defaultVideoModel = resolveVideoDelegate(settings, storage, models)
    const defaultTtsModel = resolveAudioTtsDelegate(settings, storage, models)
    const defaultSttModel = resolveAudioTranscriptionDelegate(settings, storage, models)
    const node: MediaGraphNode = {
      id: nextId(kind),
      kind,
      label: `${WORKFLOW_NODE_KIND_LABELS[kind]} ${count}`,
      ...(kind === 'video' && defaultVideoModel ? {
        modelRecordId: defaultVideoModel.id,
        operation: ((defaultVideoModel.mediaConfig as VideoMediaConfig | null)?.operation) ?? 'image-to-video',
      } : {}),
      ...(kind === 'narration' && defaultTtsModel ? {
        modelRecordId: defaultTtsModel.id,
        operation: ((defaultTtsModel.mediaConfig as AudioMediaConfig | null)?.operation) ?? 'text-to-speech',
      } : {}),
      ...(kind === 'transcription' && defaultSttModel ? {
        modelRecordId: defaultSttModel.id,
        operation: 'audio-transcription',
      } : {}),
    }
    const nextNodes = [...nodes, node]
    let nextTimeline = timeline
    if (kind === 'video') {
      nextTimeline = {
        ...timeline,
        clips: [...timeline.clips, { slotId: nextId('slot'), nodeId: node.id, assetId: '' }],
      }
    } else if (kind === 'narration') {
      nextTimeline = {
        ...timeline,
        audioTracks: [...timeline.audioTracks, { trackId: nextId('track'), nodeId: node.id, assetId: '', role: 'narration', offsetMs: 0, volume: 1 }],
      }
    }
    await persistGraph(nextNodes, edges, nextTimeline)
  }

  const markEdited = useCallback((): void => {
    dirtyRef.current = true
    ++editVersion.current
    setDirty(true)
  }, [])

  const updateNode = useCallback((nodeId: string, patch: Partial<MediaGraphNode>): void => {
    if (mutationBusyRef.current) return
    markEdited()
    if ('modelRecordId' in patch && !patch.modelRecordId && nodeId in extraDraftsRef.current) {
      const drafts = { ...extraDraftsRef.current }
      delete drafts[nodeId]
      extraDraftsRef.current = drafts
      setNodeExtraDrafts(drafts)
      setNodeExtraErrors(prev => {
        const errors = { ...prev }
        delete errors[nodeId]
        return errors
      })
    }
    setGraph(prev => prev ? {
      ...prev,
      nodes: prev.nodes.map(n => n.id === nodeId ? { ...n, ...patch } : n),
    } : prev)
  }, [markEdited])

  const updateNodeParam = useCallback((nodeId: string, key: string, value: unknown): void => {
    if (mutationBusyRef.current) return
    markEdited()
    setGraph(prev => prev ? {
      ...prev,
      nodes: prev.nodes.map(n => {
        if (n.id !== nodeId) return n
        const nextParams = { ...(n.params ?? {}) }
        if (value === undefined || value === '') delete nextParams[key]
        else nextParams[key] = value
        return { ...n, params: Object.keys(nextParams).length ? nextParams : undefined }
      }),
    } : prev)
  }, [markEdited])

  const handleExtraDraftChange = useCallback((nodeId: string, raw: string): void => {
    if (mutationBusyRef.current) return
    markEdited()
    const drafts = { ...extraDraftsRef.current, [nodeId]: raw }
    extraDraftsRef.current = drafts
    setNodeExtraDrafts(drafts)
  }, [markEdited])

  const handleExtraDraftCommit = useCallback((nodeId: string, raw: string): void => {
    if (extraDraftsRef.current[nodeId] !== raw) return
    const result = parseAndValidateNodeExtra(raw)
    setNodeExtraErrors(prev => {
      if (!result.ok) return { ...prev, [nodeId]: result.error }
      if (!prev[nodeId]) return prev
      const next = { ...prev }
      delete next[nodeId]
      return next
    })
  }, [])

  const commitCurrentGraph = async (): Promise<void> => {
    if (!graph || mutationBusy) return
    await persistGraph(graph.nodes, graph.edges, graph.timeline)
  }

  const removeNode = useCallback(async (nodeId: string): Promise<void> => {
    const latest = graphRef.current
    if (!latest || mutationBusyRef.current) return
    const nextNodes = latest.nodes.filter(n => n.id !== nodeId)
    const nextEdges = latest.edges.filter(e => e.fromNodeId !== nodeId && e.toNodeId !== nodeId)
    const nextTimeline: MediaTimelineState = {
      ...latest.timeline,
      clips: latest.timeline.clips.filter(c => c.nodeId !== nodeId),
      audioTracks: latest.timeline.audioTracks.filter(t => t.nodeId !== nodeId),
    }
    const saved = await persistGraph(nextNodes, nextEdges, nextTimeline)
    if (saved) {
      setFromNodeId(prev => {
        if (prev === nodeId) { setFromPort(''); return '' }
        return prev
      })
      setToNodeId(prev => {
        if (prev === nodeId) { setToPort(''); return '' }
        return prev
      })
    }
  }, [persistGraph])

  const handleSelectFromNode = (nodeId: string): void => {
    setFromNodeId(nodeId)
    const node = nodes.find(n => n.id === nodeId)
    const outs = node ? MEDIA_NODE_PORTS[node.kind].filter(p => p.direction === 'out') : []
    const autoOut = outs.length === 1 ? outs[0].name : ''
    setFromPort(autoOut)
    if (toNodeId === nodeId) {
      setToNodeId('')
      setToPort('')
    } else if (autoOut && toNodeId) {
      const targetNode = nodes.find(n => n.id === toNodeId)
      const ins = targetNode ? MEDIA_NODE_PORTS[targetNode.kind].filter(p => p.direction === 'in') : []
      const compatible = ins.filter(p => canConnectMediaPorts(nodes, edges, nodeId, autoOut, toNodeId, p.name).ok)
      setToPort(compatible.length === 1 ? compatible[0].name : '')
    }
  }

  const handleSelectToNode = (nodeId: string): void => {
    setToNodeId(nodeId)
    const node = nodes.find(n => n.id === nodeId)
    const ins = node ? MEDIA_NODE_PORTS[node.kind].filter(p => p.direction === 'in') : []
    if (fromNodeId && fromPort) {
      const compatible = ins.filter(p => canConnectMediaPorts(nodes, edges, fromNodeId, fromPort, nodeId, p.name).ok)
      setToPort(compatible.length ? compatible[0].name : (ins.length === 1 ? ins[0].name : ''))
    } else {
      setToPort(ins.length === 1 ? ins[0].name : '')
    }
  }

  const addEdge = async (): Promise<void> => {
    if (!graph || mutationBusy || !fromNodeId || !fromPort || !toNodeId || !toPort) return
    const check = canConnectMediaPorts(graph.nodes, graph.edges, fromNodeId, fromPort, toNodeId, toPort)
    if (!check.ok) {
      setError(check.reason)
      toast.warning(check.reason)
      return
    }
    const edge: MediaGraphEdge = { id: nextId('edge'), fromNodeId, fromPort, toNodeId, toPort }
    const saved = await persistGraph(graph.nodes, [...graph.edges, edge], graph.timeline)
    if (saved) {
      setFromPort('')
      setToPort('')
    }
  }

  const removeEdge = async (edgeId: string): Promise<void> => {
    if (!graph || mutationBusy) return
    await persistGraph(graph.nodes, graph.edges.filter(e => e.id !== edgeId), graph.timeline)
  }

  const importCanvasImageForNode = useCallback(async (nodeId: string, canvasImage: CanvasImage): Promise<void> => {
    if (!graphRef.current || mutationBusyRef.current) return
    const source = getEngineSource()
    setUploading(true)
    try {
      const item = canvasImage.result.items[0]
      const imported = await importResultAssetToMedia(sessionId, canvasImage.result.runId, item.assetId)
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(prev => prev.some(a => a.assetId === imported.assetId) ? prev : [imported, ...prev])
      const latest = graphRef.current
      if (!latest) return
      const nextNodes = latest.nodes.map(n => n.id === nodeId ? { ...n, assetId: imported.assetId, status: 'succeeded' as const } : n)
      const saved = await persistGraph(nextNodes, latest.edges, latest.timeline, latest.revision)
      if (saved) toast.info(`已绑定静帧：${item.name}`)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '导入画布图片失败')
    } finally {
      if (mountedRef.current && source === getEngineSource()) setUploading(false)
    }
  }, [sessionId, persistGraph])

  const triggerUploadImage = useCallback((nodeId: string): void => {
    if (mutationBusyRef.current) return
    uploadTargetNodeId.current = nodeId
    imageInputRef.current?.click()
  }, [])

  const handleImageUpload = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    const targetNode = uploadTargetNodeId.current
    uploadTargetNodeId.current = null
    if (!file || !targetNode || !graphRef.current?.nodes.some(node => node.id === targetNode) || mutationBusyRef.current) return
    const source = getEngineSource()
    setUploading(true)
    try {
      const uploaded = await uploadMediaAsset(sessionId, 'image', file, 'uploaded')
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(prev => [uploaded, ...prev])
      const latest = graphRef.current
      if (!latest) return
      const nextNodes = latest.nodes.map(n => n.id === targetNode ? { ...n, assetId: uploaded.assetId, status: 'succeeded' as const } : n)
      const saved = await persistGraph(nextNodes, latest.edges, latest.timeline, latest.revision)
      if (saved) toast.info(`已上传静帧：${file.name}`)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '上传图片失败')
    } finally {
      if (mountedRef.current && source === getEngineSource()) setUploading(false)
    }
  }

  const handleBgmUpload = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !graph || mutationBusy) return
    const source = getEngineSource()
    setUploading(true)
    try {
      const uploaded = await uploadMediaAsset(sessionId, 'audio', file, 'imported')
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(prev => [uploaded, ...prev])
      const latest = graphRef.current
      if (!latest) return
      const nextTimeline: MediaTimelineState = {
        ...latest.timeline,
        audioTracks: [
          ...latest.timeline.audioTracks,
          { trackId: nextId('bgm'), assetId: uploaded.assetId, role: 'bgm', offsetMs: 0, volume: 0.35 },
        ],
      }
      const saved = await persistGraph(latest.nodes, latest.edges, nextTimeline, latest.revision)
      if (saved) {
        notifyMediaAssetsUpdated(sessionId)
        toast.info(`已导入背景音：${file.name}`)
      }
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '导入背景音失败')
    } finally {
      if (mountedRef.current && source === getEngineSource()) setUploading(false)
    }
  }

  const runNode = useCallback(async (nodeId: string, force = false): Promise<void> => {
    const latest = graphRef.current
    if (!latest || mutationBusyRef.current) return
    const source = getEngineSource()
    const targetNode = latest.nodes.find(n => n.id === nodeId)
    const currentCaps = capsRef.current
    const currentFfmpeg = ffmpegRef.current
    if (targetNode?.kind === 'film' && currentCaps && !currentCaps.mediaExport) {
      const msg = '当前配对引擎不支持 MP4 导出接口，请升级引擎后再试。'
      setError(msg)
      toast.warning(msg)
      return
    }
    if (currentCaps?.mediaExport && !currentFfmpeg?.available) {
      const reason = currentFfmpeg?.missingReasons.join('；') || '尚未确认视频合成组件可用，请重新检测'
      if (targetNode?.kind === 'film') {
        setError(`当前主机 FFmpeg/FFprobe 未就绪（${reason}），无法导出 MP4 成片。`)
        return
      }
      if (targetNode?.kind === 'video' || targetNode?.kind === 'narration') {
        const proceed = await confirmDialog({
          title: 'FFmpeg 未就绪，仍要发起付费媒体生成？',
          body: `当前无法确认可以合成 MP4 成片（${reason}）。确认要继续调用供应商生成吗？`,
          confirmText: '继续生成',
        })
        if (!proceed) return
      }
    }
    if (!mountedRef.current || source !== getEngineSource() || graphRef.current !== latest || mutationBusyRef.current) return
    setBusyNodeId(nodeId)
    setError('')
    try {
      const saved = await persistGraph(latest.nodes, latest.edges, latest.timeline)
      if (!saved || !mountedRef.current || source !== getEngineSource()) return
      const res = await executeMediaGraphNode(sessionId, nodeId, { force, waitForCompletion: true })
      if (!mountedRef.current || source !== getEngineSource()) return
      replaceGraph(res.graph)
      const [refreshedAssets] = await Promise.all([
        listMediaAssets(sessionId),
        currentCaps?.mediaJobs ? refreshJobs() : Promise.resolve(),
      ])
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(refreshedAssets)
      notifyMediaAssetsUpdated(sessionId)
      if (res.exportAsset) {
        toast.info(`成片已导出：${res.exportAsset.name}`)
        setTab('exports')
      } else if (res.skippedNodeIds.includes(nodeId) && !force) {
        toast.info('该节点输入未变化，已沿用现有产物，未重复扣费。')
      } else {
        toast.info('节点执行完成。')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '节点执行失败'
      if (mountedRef.current && source === getEngineSource()) {
        setError(msg)
        toast.warning(msg)
        setGraphSyncPending(true)
        if (currentCaps?.mediaJobs) void refreshJobs()
      }
    } finally {
      if (mountedRef.current && source === getEngineSource()) setBusyNodeId(null)
    }
  }, [persistGraph, refreshJobs, replaceGraph, sessionId])

  const publishJobUpdate = (updated: MediaJobRecord): void => {
    ++jobVersion.current
    setJobs(prev => prev.map(j => j.jobId === updated.jobId && j.updatedAt <= updated.updatedAt ? updated : j))
  }

  const handleCancelJob = async (jobId: string, button: HTMLButtonElement): Promise<void> => {
    if (busyJobId) return
    const source = getEngineSource()
    focusWorkflowTabBeforeDisabling(button)
    setBusyJobId(jobId)
    try {
      const updated = await cancelMediaJob(sessionId, jobId)
      if (!mountedRef.current || source !== getEngineSource()) return
      publishJobUpdate(updated)
      toast.info(updated.status === 'cancelled'
        ? '作业已停止。'
        : '已向供应商发送取消请求（运行中的任务可能仍会计费，状态将在确认后更新）。')
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '取消作业失败')
    } finally {
      if (mountedRef.current && source === getEngineSource()) setBusyJobId(null)
    }
  }

  const handleReconcileJob = async (jobId: string, action: 'resume_with_request_id' | 'mark_failed', button: HTMLButtonElement): Promise<void> => {
    if (busyJobId) return
    const requestId = reconcileInputs[jobId]?.trim()
    if (action === 'resume_with_request_id' && !requestId) return
    const source = getEngineSource()
    focusWorkflowTabBeforeDisabling(button)
    setBusyJobId(jobId)
    try {
      const updated = await reconcileMediaJob(sessionId, jobId, action === 'resume_with_request_id' ? { action, requestId } : { action })
      if (!mountedRef.current || source !== getEngineSource()) return
      publishJobUpdate(updated)
      setGraphSyncPending(true)
      toast.info(action === 'resume_with_request_id' ? '已绑定上游请求 ID，正在续查状态。' : '已更新待核对作业状态。')
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '核对作业失败')
    } finally {
      if (mountedRef.current && source === getEngineSource()) setBusyJobId(null)
    }
  }

  const updateTimeline = (updater: (prev: MediaTimelineState) => MediaTimelineState): void => {
    if (!graphRef.current || mutationBusyRef.current) return
    markEdited()
    setGraph(prev => prev ? { ...prev, timeline: updater(prev.timeline) } : prev)
  }
  const updateTimelineSettings = (patch: Partial<MediaTimelineState>): void => updateTimeline(t => ({ ...t, ...patch }))
  const normalizeTimelineField = (field: 'width' | 'height' | 'fps', value: number): void => {
    const normalized = normalizedTimelineValue(field, value)
    if (normalized !== value) updateTimelineSettings({ [field]: normalized })
  }
  const updateClip = (slotId: string, patch: Partial<TimelineClipSlot>): void => updateTimeline(t => ({
    ...t, clips: t.clips.map(clip => clip.slotId === slotId ? { ...clip, ...patch } : clip),
  }))
  const updateAudioTrack = (trackId: string, patch: Partial<TimelineAudioTrack>): void => updateTimeline(t => ({
    ...t, audioTracks: t.audioTracks.map(track => track.trackId === trackId ? { ...track, ...patch } : track),
  }))

  const applyTimelineStructure = async (nextTimeline: MediaTimelineState): Promise<void> => {
    if (!graph || mutationBusyRef.current) return
    updateTimeline(() => nextTimeline)
    if (timelineSourceError(nextTimeline) || timelineTrimError(nextTimeline)) return
    await persistGraph(graph.nodes, graph.edges, nextTimeline)
  }

  const reorderClip = async (fromIdx: number, toIdx: number): Promise<void> => {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= timeline.clips.length || toIdx >= timeline.clips.length) return
    const nextClips = [...timeline.clips]
    const [moved] = nextClips.splice(fromIdx, 1)
    nextClips.splice(toIdx, 0, moved)
    await applyTimelineStructure({ ...timeline, clips: nextClips })
  }

  const removeClip = async (slotId: string): Promise<void> => {
    await applyTimelineStructure({ ...timeline, clips: timeline.clips.filter(c => c.slotId !== slotId) })
  }

  const addClipSlot = (): void => {
    const slot: TimelineClipSlot = { slotId: nextId('slot'), assetId: '' }
    updateTimeline(previous => ({ ...previous, clips: [...previous.clips, slot] }))
  }

  const removeAudioTrack = async (trackId: string): Promise<void> => {
    await applyTimelineStructure({ ...timeline, audioTracks: timeline.audioTracks.filter(t => t.trackId !== trackId) })
  }

  const canExport = Boolean(graph && !mutationBusy && timeline.clips.length && caps?.mediaExport && ffmpeg?.available)
  const runExport = async (): Promise<void> => {
    if (!graph || !canExport) return
    const assetIdFor = (entry: TimelineClipSlot | TimelineAudioTrack, graph: SessionMediaGraph): string =>
      (entry.nodeId ? graph.nodes.find(node => node.id === entry.nodeId)?.assetId : undefined) || entry.assetId
    const invalid = timelineTrimError(graph.timeline)
      ?? (graph.timeline.clips.some(slot => !assetIdFor(slot, graph)) ? '存在尚未生成或未选择视频的镜头槽位，请先执行对应视频节点或移除空槽位。' : undefined)
      ?? (graph.timeline.audioTracks.some(track => !assetIdFor(track, graph)) ? '存在尚未生成或未选择音频的音轨，请先执行旁白节点或移除空音轨。' : undefined)
    if (invalid) {
      setError(invalid)
      toast.warning(invalid)
      return
    }
    const source = getEngineSource()
    setExporting(true)
    setError('')
    try {
      const saved = await persistGraph(graph.nodes, graph.edges, graph.timeline)
      if (!saved || !mountedRef.current || source !== getEngineSource()) return
      const result = await exportMediaTimeline(sessionId, {
        ...saved.timeline,
        clips: saved.timeline.clips.map(slot => ({ ...slot, assetId: assetIdFor(slot, saved) })),
        audioTracks: saved.timeline.audioTracks.map(track => ({ ...track, assetId: assetIdFor(track, saved) })),
      })
      if (!mountedRef.current || source !== getEngineSource()) return
      const refreshed = await listMediaAssets(sessionId)
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(refreshed)
      notifyMediaAssetsUpdated(sessionId)
      toast.info(`已导出成片：${result.asset.name}`)
      setTab('exports')
    } catch (err) {
      const msg = err instanceof Error ? err.message : '导出短片 MP4 失败'
      if (mountedRef.current && source === getEngineSource()) {
        setError(msg)
        toast.warning(msg)
      }
    } finally {
      if (mountedRef.current && source === getEngineSource()) setExporting(false)
    }
  }

  const selectedFromNode = nodes.find(n => n.id === fromNodeId)
  const selectedToNode = nodes.find(n => n.id === toNodeId)
  const fromOutPorts = selectedFromNode ? MEDIA_NODE_PORTS[selectedFromNode.kind].filter(p => p.direction === 'out') : []
  const toInPorts = selectedToNode ? MEDIA_NODE_PORTS[selectedToNode.kind].filter(p => p.direction === 'in') : []
  const edgePreviewCheck = fromNodeId && fromPort && toNodeId && toPort
    ? canConnectMediaPorts(nodes, edges, fromNodeId, fromPort, toNodeId, toPort)
    : null

  const nodeLabel = (id: string): string => nodes.find(n => n.id === id)?.label ?? id

  const missingEngineCaps = useMemo(() => {
    if (!caps) return []
    const missing: string[] = []
    if (!caps.mediaJobs) missing.push('媒体作业接口')
    if (!caps.mediaAssetsStream) missing.push('Range 流式播放接口')
    if (!caps.mediaExport) missing.push('FFmpeg 导出接口')
    return missing
  }, [caps])

  const clipDurations = useMemo(
    () => timeline.clips.map(clip => clipDurationMs(clip, nodes, assetMap)),
    [timeline.clips, nodes, assetMap],
  )
  const totalTimelineMs = useMemo(
    () => clipDurations.reduce((sum, ms) => sum + ms, 0),
    [clipDurations],
  )
  const ffmpegInstallGuide = ffmpeg?.available === false && !ffmpegSetupBusy && !ffmpegInstalling && !isRemoteEngine()
    ? getSystemFfmpegInstallGuide(navigator.platform)
    : null

  return (
    <section
      ref={drawerRef}
      tabIndex={-1}
      className="canvas-workflow"
      aria-label="画布短片工作流"
      data-testid="canvas-media-workflow"
      hidden={!open}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          const target = event.target instanceof Element ? event.target : null
          if (!target?.closest('input, textarea, select')) {
            event.preventDefault()
            onClose()
          }
        }
      }}
    >
      <header className="canvas-workflow__header">
        <div className="canvas-workflow__header-top">
          <div className="canvas-workflow__header-title">
            <Icon name="sparkles" size={15} />
            <strong>短片工作流</strong>
            {graph && <span className="canvas-workflow__badge">r{graph.revision}{dirty ? ' · 未保存' : ''}</span>}
            {caps?.mediaExport && (
              <span
                className={`canvas-workflow__badge ${ffmpeg?.available ? 'canvas-workflow__badge--ok' : 'canvas-workflow__badge--warn'}`}
                title={ffmpeg?.available ? `${ffmpeg.ffmpegPath} (${ffmpeg.ffmpegVersion ?? ''})` : ffmpeg?.missingReasons.join('；') || ffmpegProbeError}
                data-testid="ffmpeg-capability-badge"
              >
                {ffmpeg?.available ? `FFmpeg 就绪 (${ffmpeg.videoEncoder || 'H.264'}/AAC)`
                  : ffmpegChecking ? 'FFmpeg 检测中…' : ffmpeg ? 'FFmpeg 未就绪' : 'FFmpeg 状态未确认'}
              </span>
            )}
          </div>
          <div className="canvas-workflow__header-actions">
            <button
              type="button"
              className="canvas-workflow__icon-btn"
              disabled={loading || mutationBusy}
              onClick={() => void reloadWorkflow()}
              aria-label="刷新工作流"
              title="从引擎重新加载最新状态"
            >
              <Icon name="refresh" size={14} />
            </button>
            <button
              type="button"
              className="canvas-workflow__icon-btn"
              onClick={onClose}
              aria-label="关闭短片工作流"
              title="关闭（保留当前编辑草稿）"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
        <div className="canvas-workflow__tabs" role="tablist" aria-label="短片工作流视图" onKeyDown={event => {
          const index = WORKFLOW_TABS.indexOf(tab)
          const next = event.key === 'Home' ? WORKFLOW_TABS[0] : event.key === 'End' ? WORKFLOW_TABS.at(-1)
            : event.key === 'ArrowRight' ? WORKFLOW_TABS[(index + 1) % WORKFLOW_TABS.length]
              : event.key === 'ArrowLeft' ? WORKFLOW_TABS[(index + WORKFLOW_TABS.length - 1) % WORKFLOW_TABS.length] : undefined
          if (!next) return
          event.preventDefault()
          setTab(next)
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-testid="workflow-tab-${next}"]`)?.focus()
        }}>
          {WORKFLOW_TABS.map((view, index) => <button key={view} type="button" role="tab" id={`${tabId}-tab-${view}`} aria-controls={`${tabId}-panel-${view}`}
            tabIndex={tab === view ? 0 : -1} aria-selected={tab === view} className={`canvas-workflow__tab${tab === view ? ' is-active' : ''}`}
            onClick={() => setTab(view)} data-testid={`workflow-tab-${view}`}>
            {[`执行图 (${nodes.length})`, `时间线 (${timeline.clips.length} 镜)`, `成片与资产 (${exportAssets.length})`][index]}
          </button>)}
        </div>
      </header>

      <input ref={imageInputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={e => void handleImageUpload(e)} />
      <input ref={bgmInputRef} type="file" accept="audio/mpeg,audio/wav,audio/mp4,audio/ogg,audio/aac,.mp3,.wav,.m4a,.ogg" hidden onChange={e => void handleBgmUpload(e)} />

      <div ref={bodyRef} className="canvas-workflow__body">
        {loading ? (
          <div className="media-asset-player__status" role="status"><Spinner size={15} /> 正在加载画布短片工作流…</div>
        ) : !caps?.mediaGraph ? (
          <div className="canvas-workflow__banner canvas-workflow__banner--warn" role="alert">
            <span>当前引擎不支持多模态执行图与短片导出，请升级到配套引擎后再试。</span>
          </div>
        ) : (
          <>
            {missingEngineCaps.length > 0 && (
              <div className="canvas-workflow__banner canvas-workflow__banner--warn" role="status">
                <span>当前配对引擎缺少以下媒体能力：{missingEngineCaps.join('、')}。部分制作或导出功能受限，请升级引擎。</span>
              </div>
            )}

            {caps.mediaExport && (!ffmpeg?.available || ffmpegInstalling) && (
              <div className="canvas-workflow__banner canvas-workflow__banner--warn canvas-workflow__ffmpeg-banner" data-testid="ffmpeg-setup-banner">
                <div className="canvas-workflow__ffmpeg-info">
                  {!ffmpeg ? (
                    <span>尚未确认 FFmpeg 是否可用。检测通过前无法导出 MP4。</span>
                  ) : isRemoteEngine() ? (
                    <span>导出 MP4 需要在远端主机安装 FFmpeg 与 FFprobe（含 H.264 / AAC 编码器）。配置后点击「重新检测」。</span>
                  ) : (
                    <span>导出 MP4 需要 FFmpeg（含 H.264 / AAC 编码器）。可一键安装，也可以选择已有目录。</span>
                  )}
                  {ffmpeg && ffmpeg.missingReasons.length > 0 && (
                    <span className="canvas-workflow__ffmpeg-detail">当前检测结果：{ffmpeg.missingReasons.join('；')}</span>
                  )}
                  {ffmpegInstallGuide && (
                    <div data-testid="ffmpeg-system-install-guide">
                      <strong>{ffmpegInstallGuide.label} 系统安装指引</strong>
                      <div>{ffmpegInstallGuide.instructions}</div>
                      <div>装好后点击「重新检测」。若仍未识别，可点击「选择已有目录」，选中同时包含两个程序的目录。</div>
                    </div>
                  )}
                </div>

                {ffmpegInstalling ? (
                  <div className="canvas-workflow__ffmpeg-progress" data-testid="ffmpeg-install-progress">
                    <div className="canvas-workflow__ffmpeg-progress-row">
                      <span className="canvas-workflow__ffmpeg-progress-text">
                        <Spinner size={13} />
                        {ffmpegProgress?.stage === 'done' && ffmpegChecking ? '正在确认引擎已识别 FFmpeg…' : ffmpegProgress?.message || '正在安装 FFmpeg…'}
                      </span>
                      {typeof ffmpegProgress?.percent === 'number' && (
                        <span className="canvas-workflow__ffmpeg-progress-pct">{ffmpegProgress.percent}%</span>
                      )}
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={!canCancelFfmpeg}
                        onClick={() => void handleCancelFfmpegInstall()}
                        data-testid="ffmpeg-cancel-install"
                      >
                        {ffmpegCancelling ? '正在取消…' : '取消安装'}
                      </button>
                    </div>
                    <div className="canvas-workflow__progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={ffmpegProgress?.percent ?? undefined}>
                      <div
                        className={`canvas-workflow__progress-fill${typeof ffmpegProgress?.percent !== 'number' ? ' is-indeterminate' : ''}`}
                        style={typeof ffmpegProgress?.percent === 'number' ? { width: `${Math.max(4, Math.min(100, ffmpegProgress.percent))}%` } : undefined}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="canvas-workflow__ffmpeg-actions">
                    {!isRemoteEngine() && (
                      <>
                        <button
                          type="button"
                          className="btn btn--sm btn--primary"
                          disabled={ffmpegSetupBusy}
                          onClick={() => void handleInstallFfmpeg()}
                          data-testid="ffmpeg-one-click-install"
                        >
                          一键安装 FFmpeg
                        </button>
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={ffmpegSetupBusy}
                          onClick={() => void handlePickFfmpegDirectory()}
                          data-testid="ffmpeg-pick-directory"
                        >
                          选择已有目录
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={ffmpegSetupBusy}
                      onClick={() => void recheckFfmpegCapabilities(true)}
                      data-testid="ffmpeg-recheck"
                    >
                      {ffmpegChecking ? '检测中…' : '重新检测'}
                    </button>
                  </div>
                )}

                {(ffmpegActionError || ffmpegProbeError) && (
                  <div className="canvas-workflow__ffmpeg-error" role="alert" data-testid="ffmpeg-install-error">
                    <span><ErrorText message={ffmpegActionError || ffmpegProbeError} fallback="无法检测 FFmpeg。" /></span>
                    <DismissButton onDismiss={() => { setFfmpegActionError(''); setFfmpegProbeError('') }} />
                  </div>
                )}
              </div>
            )}

            {reconcileJobs.length > 0 && (
              <div className="canvas-workflow__reconcile-card" role="alert" data-testid="reconcile-jobs-panel">
                <strong>存在 {reconcileJobs.length} 个待人工核对的媒体作业（禁止自动重发以防重复计费）</strong>
                {reconcileJobs.map(job => (
                  <div key={job.jobId} className="canvas-workflow__row">
                    <span>作业 {job.jobId}（{job.operation}）：<ErrorText message={job.errorMessage || ''} fallback="提交回执丢失" /></span>
                    <input
                      className="field__input"
                      aria-label={`作业 ${job.jobId} 上游 request_id`}
                      placeholder="粘贴供应商 request_id 以续查"
                      value={reconcileInputs[job.jobId] ?? ''}
                      disabled={Boolean(busyJobId)}
                      onChange={event => {
                        const value = event.currentTarget.value
                        setReconcileInputs(prev => ({ ...prev, [job.jobId]: value }))
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn--sm btn--primary"
                      disabled={Boolean(busyJobId) || !reconcileInputs[job.jobId]?.trim()}
                      onClick={event => void handleReconcileJob(job.jobId, 'resume_with_request_id', event.currentTarget)}
                    >
                      续查状态
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={Boolean(busyJobId)}
                      onClick={event => void handleReconcileJob(job.jobId, 'mark_failed', event.currentTarget)}
                    >
                      确认失败
                    </button>
                  </div>
                ))}
              </div>
            )}

            {caps.mediaJobs && (activeJobs.length > 0 || jobsError || jobsRefreshing) && (
              <div className="canvas-workflow__banner" data-testid="active-media-jobs-panel">
                <div className="canvas-workflow__row">
                  {jobsError ? (
                    <span className="canvas-workflow__error canvas-workflow__error--dismissible" role="alert">
                      <span>未能读取作业状态：<ErrorText message={jobsError} /></span>
                      <DismissButton onDismiss={() => setJobsError('')} />
                    </span>
                  ) : (
                    <span role="status">进行中作业（{activeJobs.length}）：</span>
                  )}
                  {activeJobs.map(job => (
                    <span key={job.jobId} className="canvas-workflow__row">
                      <span className="canvas-workflow__badge">
                        {job.operation} · {JOB_STATUS_LABELS[job.status]}
                      </span>
                      {job.status !== 'cancel_requested' && (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={Boolean(busyJobId)}
                          onClick={event => void handleCancelJob(job.jobId, event.currentTarget)}
                        >
                          取消作业
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                <button type="button" className="btn btn--sm" disabled={jobsRefreshing || Boolean(busyJobId)} onClick={event => void refreshJobStatus(event.currentTarget)}>
                  {jobsRefreshing && <Spinner size={12} />} 刷新状态
                </button>
              </div>
            )}

            {error && (
              <div className="canvas-workflow__error-bar" role="alert">
                <span className="canvas-workflow__error"><ErrorText message={error} /></span>
                <button type="button" className="canvas-workflow__icon-btn" aria-label="清除错误提示" onClick={() => setError('')}>
                  <Icon name="close" size={12} />
                </button>
              </div>
            )}

            <div className="canvas-workflow__panel canvas-workflow__panel--graph" role="tabpanel" id={`${tabId}-panel-graph`} aria-labelledby={`${tabId}-tab-graph`} hidden={tab !== 'graph'}>
              {tab === 'graph' && <>
                <div className="canvas-workflow__toolbar">
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('storyboard')} data-testid="add-node-storyboard">+ 分镜</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('image')} data-testid="add-node-image">+ 静帧</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('video')} data-testid="add-node-video">+ 视频镜头</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('narration')} data-testid="add-node-narration">+ 旁白配音</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('transcription')} data-testid="add-node-transcription">+ 音频转写</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('film')} data-testid="add-node-film">+ 成片合成</button>
                  <button type="button" className="btn btn--sm btn--primary canvas-workflow__save-btn" disabled={mutationBusy} onClick={() => void commitCurrentGraph()} data-testid="save-media-graph">
                    {saving ? <Spinner size={12} /> : null} 保存执行图
                  </button>
                </div>

                <h3 className="canvas-workflow__section-title">
                  <span>可执行节点</span>
                  <span>共 {nodes.length} 个</span>
                </h3>

                {nodes.length === 0 ? (
                  <div className="canvas-workflow__empty-card">
                    <span>点击上方按钮添加「分镜」「静帧」「视频镜头」「旁白配音」「音频转写」或「成片合成」，即可搭建可执行短片流程。</span>
                  </div>
                ) : (
                  <div className="canvas-workflow__nodes">
                    {nodes.map(node => (
                      <WorkflowNodeCard
                        key={node.id}
                        node={node}
                        sessionId={sessionId}
                        boundAsset={node.assetId ? assetMap.get(node.assetId) : undefined}
                        running={busyNodeId === node.id}
                        mutationBusy={mutationBusy}
                        chatModels={chatModels}
                        imageModels={imageModels}
                        videoModels={videoModels}
                        ttsModels={ttsModels}
                        transcriptionModels={transcriptionModels}
                        imageAssets={imageAssets}
                        audioAssets={audioAssets}
                        canvasImages={canvasImages}
                        extraDraft={nodeExtraDrafts[node.id]}
                        extraError={nodeExtraErrors[node.id]}
                        onUpdateNode={updateNode}
                        onUpdateNodeParam={updateNodeParam}
                        onExtraDraftChange={handleExtraDraftChange}
                        onExtraDraftCommit={handleExtraDraftCommit}
                        onRemoveNode={removeNode}
                        onRunNode={runNode}
                        onTriggerUploadImage={triggerUploadImage}
                        onImportCanvasImage={importCanvasImageForNode}
                      />
                    ))}
                  </div>
                )}

                <h3 className="canvas-workflow__section-title">
                  <span>执行连线（有类型端口）</span>
                  <span>共 {edges.length} 条</span>
                </h3>

                <fieldset className="canvas-workflow__edge-builder" aria-label="添加执行连线" disabled={mutationBusy}>
                  <label className="canvas-workflow__field">
                    <span>上游节点</span>
                    <select value={fromNodeId} onChange={e => handleSelectFromNode(e.currentTarget.value)} data-testid="edge-from-node">
                      <option value="">选择上游节点</option>
                      {nodes.filter(n => MEDIA_NODE_PORTS[n.kind].some(p => p.direction === 'out')).map(n => (
                        <option key={n.id} value={n.id}>{n.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="canvas-workflow__field">
                    <span>输出端口</span>
                    <select value={fromPort} onChange={e => setFromPort(e.currentTarget.value)} disabled={!selectedFromNode} data-testid="edge-from-port">
                      <option value="">选择输出端口</option>
                      {fromOutPorts.map(p => (
                        <option key={p.name} value={p.name}>{p.label} ({p.dataType})</option>
                      ))}
                    </select>
                  </label>
                  <label className="canvas-workflow__field">
                    <span>下游节点</span>
                    <select value={toNodeId} onChange={e => handleSelectToNode(e.currentTarget.value)} data-testid="edge-to-node">
                      <option value="">选择下游节点</option>
                      {nodes.filter(n => n.id !== fromNodeId && MEDIA_NODE_PORTS[n.kind].some(p => p.direction === 'in')).map(n => (
                        <option key={n.id} value={n.id}>{n.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="canvas-workflow__field">
                    <span>输入端口</span>
                    <select value={toPort} onChange={e => setToPort(e.currentTarget.value)} disabled={!selectedToNode} data-testid="edge-to-port">
                      <option value="">选择输入端口</option>
                      {toInPorts.map(p => {
                        const compat = fromNodeId && fromPort ? canConnectMediaPorts(nodes, edges, fromNodeId, fromPort, toNodeId, p.name) : null
                        return (
                          <option key={p.name} value={p.name} disabled={compat !== null && !compat.ok}>
                            {p.label} ({p.dataType}){compat && !compat.ok ? ' · 不兼容' : ''}
                          </option>
                        )
                      })}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    disabled={!fromNodeId || !fromPort || !toNodeId || !toPort || mutationBusy || (edgePreviewCheck !== null && !edgePreviewCheck.ok)}
                    onClick={() => void addEdge()}
                    data-testid="add-media-edge"
                  >
                    添加连线
                  </button>
                  {edgePreviewCheck && !edgePreviewCheck.ok && (
                    <span className="canvas-workflow__edge-hint">{edgePreviewCheck.reason}</span>
                  )}
                </fieldset>

                {edges.length > 0 && (
                  <div className="canvas-workflow__edge-list">
                    {edges.map(edge => (
                      <div key={edge.id} className="canvas-workflow__edge-item" data-workflow-edge-id={edge.id}>
                        <span>{nodeLabel(edge.fromNodeId)}.<code>{edge.fromPort}</code> → {nodeLabel(edge.toNodeId)}.<code>{edge.toPort}</code></span>
                        <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void removeEdge(edge.id)}>移除连线</button>
                      </div>
                    ))}
                  </div>
                )}
              </>}
            </div>

            <div className="canvas-workflow__panel" role="tabpanel" id={`${tabId}-panel-timeline`} aria-labelledby={`${tabId}-tab-timeline`} hidden={tab !== 'timeline'}>
              {tab === 'timeline' && <fieldset className="canvas-workflow__fields" disabled={mutationBusy}>
                <div className="canvas-workflow__timeline-config">
                  <div className="canvas-workflow__param-grid">
                    <label className="canvas-workflow__field">
                      <span>宽度 (px)</span>
                      <input
                        type="number"
                        min={160}
                        max={1920}
                        step={2}
                        value={timeline.width || ''}
                        onChange={e => updateTimelineSettings({ width: Number(e.currentTarget.value) })}
                        onBlur={e => normalizeTimelineField('width', Number(e.currentTarget.value))}
                      />
                    </label>
                    <label className="canvas-workflow__field">
                      <span>高度 (px)</span>
                      <input
                        type="number"
                        min={160}
                        max={1080}
                        step={2}
                        value={timeline.height || ''}
                        onChange={e => updateTimelineSettings({ height: Number(e.currentTarget.value) })}
                        onBlur={e => normalizeTimelineField('height', Number(e.currentTarget.value))}
                      />
                    </label>
                    <label className="canvas-workflow__field">
                      <span>帧率 (fps)</span>
                      <input
                        type="number"
                        min={12}
                        max={60}
                        value={timeline.fps || ''}
                        onChange={e => updateTimelineSettings({ fps: Number(e.currentTarget.value) })}
                        onBlur={e => normalizeTimelineField('fps', Number(e.currentTarget.value))}
                      />
                    </label>
                    <label className="canvas-workflow__field">
                      <span>导出文件名</span>
                      <input
                        type="text"
                        aria-label="导出文件名"
                        value={timeline.outputName ?? 'short-film.mp4'}
                        onChange={e => updateTimelineSettings({ outputName: e.currentTarget.value })}
                      />
                    </label>
                  </div>
                  <div className="canvas-workflow__timeline-actions">
                    <label className="canvas-workflow__checkbox">
                      <input type="checkbox" checked={timeline.includeClipAudio} onChange={e => updateTimelineSettings({ includeClipAudio: e.currentTarget.checked })} />
                      <span>混入视频原声</span>
                    </label>
                    <div className="canvas-workflow__row">
                      <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void commitCurrentGraph()}>保存时间线</button>
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={!canExport}
                        onClick={() => void runExport()}
                        data-testid="export-timeline-mp4"
                      >
                        {exporting ? <Spinner size={12} /> : null}
                        导出 MP4 成片
                      </button>
                    </div>
                  </div>
                </div>

                {timeline.clips.length > 0 && (
                  <div className="canvas-workflow__track-preview" aria-label="镜头时长比例预览">
                    <div className="canvas-workflow__track-preview-head">
                      <span>画面轨预览</span>
                      <span>约 {(totalTimelineMs / 1000).toFixed(1)} 秒</span>
                    </div>
                    <div className="canvas-workflow__track-bars">
                      {timeline.clips.map((clip, idx) => {
                        const dur = clipDurations[idx]
                        const pct = totalTimelineMs > 0 ? Math.max(8, (dur / totalTimelineMs) * 100) : 100
                        const label = clip.nodeId ? nodeLabel(clip.nodeId) : (assetMap.get(clip.assetId)?.name ?? `镜头 ${idx + 1}`)
                        const ready = Boolean((clip.nodeId ? nodes.find(n => n.id === clip.nodeId)?.assetId : '') || clip.assetId)
                        return (
                          <span
                            key={clip.slotId}
                            className={`canvas-workflow__track-bar${ready ? ' is-ready' : ''}`}
                            style={{ flexGrow: pct }}
                            title={`#${idx + 1} ${label} · ${(dur / 1000).toFixed(1)}s`}
                          >
                            #{idx + 1} {label}
                          </span>
                        )
                      })}
                    </div>
                  </div>
                )}

                <h3 className="canvas-workflow__section-title">
                  <span>视频镜头轨道（按顺序拼接）</span>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={addClipSlot}>+ 添加镜头槽位</button>
                </h3>

                <div className="canvas-workflow__timeline-list" data-testid="timeline-clips-list">
                  {timeline.clips.map((clip, idx) => (
                    <div
                      key={clip.slotId}
                      onDragOver={e => {
                        if (!draggedSlot.current || mutationBusy) return
                        e.preventDefault()
                        e.dataTransfer.dropEffect = 'move'
                        if (dragOverClipIdx !== idx) setDragOverClipIdx(idx)
                      }}
                      onDragLeave={e => {
                        const related = e.relatedTarget
                        if (related instanceof Node && e.currentTarget.contains(related)) return
                        if (dragOverClipIdx === idx) setDragOverClipIdx(null)
                      }}
                      onDrop={e => {
                        if (!draggedSlot.current || mutationBusy) return
                        e.preventDefault()
                        const from = timeline.clips.findIndex(item => item.slotId === draggedSlot.current)
                        draggedSlot.current = null
                        setDragOverClipIdx(null)
                        void reorderClip(from, idx)
                      }}
                      className={`canvas-workflow__timeline-item${dragOverClipIdx === idx ? ' is-drag-over' : ''}`}
                      data-timeline-slot-id={clip.slotId}
                    >
                      <span
                        className="canvas-workflow__drag-handle"
                        title="按住拖动调整镜头顺序"
                        draggable={!mutationBusy}
                        onDragStart={e => {
                          if (mutationBusy) { e.preventDefault(); return }
                          draggedSlot.current = clip.slotId
                          e.dataTransfer.effectAllowed = 'move'
                          e.dataTransfer.setData('text/plain', clip.slotId)
                          const row = e.currentTarget.closest('.canvas-workflow__timeline-item')
                          if (row instanceof HTMLElement) e.dataTransfer.setDragImage(row, 16, 16)
                        }}
                        onDragEnd={() => { draggedSlot.current = null; setDragOverClipIdx(null) }}
                      >
                        <Icon name="grip-vertical" size={14} />
                      </span>
                      <strong className="canvas-workflow__slot-num">#{idx + 1}</strong>
                      <select
                        aria-label={`槽位 ${idx + 1} 视频来源`}
                        value={clip.nodeId ? `node:${clip.nodeId}` : clip.assetId ? `asset:${clip.assetId}` : ''}
                        onChange={e => {
                          const val = e.currentTarget.value
                          const nodeId = val.startsWith('node:') ? val.slice(5) : undefined
                          const assetId = nodeId ? nodes.find(n => n.id === nodeId)?.assetId ?? '' : val.startsWith('asset:') ? val.slice(6) : ''
                          updateClip(clip.slotId, { nodeId, assetId })
                        }}
                      >
                        <option value="">-- 选择视频节点或资产 --</option>
                        {nodes.filter(n => n.kind === 'video').map(n => (
                          <option key={n.id} value={`node:${n.id}`}>节点：{n.label}{n.assetId ? '（已生成）' : '（未生成）'}</option>
                        ))}
                        {videoAssets.map(a => (
                          <option key={a.assetId} value={`asset:${a.assetId}`}>资产：{a.name}</option>
                        ))}
                      </select>
                      <label className="canvas-workflow__compact-input">
                        <span>入点(ms)</span>
                        <input
                          type="number"
                          min={0}
                          step={100}
                          value={clip.trimStartMs ?? 0}
                          onChange={e => updateClip(clip.slotId, { trimStartMs: Math.max(0, Number(e.currentTarget.value) || 0) })}
                        />
                      </label>
                      <label className="canvas-workflow__compact-input">
                        <span>出点(ms)</span>
                        <input
                          type="number"
                          min={0}
                          step={100}
                          placeholder="全长"
                          value={clip.trimEndMs ?? ''}
                          onChange={e => updateClip(clip.slotId, { trimEndMs: e.currentTarget.value === '' ? undefined : Math.max(0, Number(e.currentTarget.value) || 0) })}
                        />
                      </label>
                      <div className="canvas-workflow__row">
                        <button type="button" className="btn btn--sm" disabled={idx === 0 || mutationBusy} onClick={() => void reorderClip(idx, idx - 1)} aria-label={`上移镜头 ${idx + 1}`}>↑</button>
                        <button type="button" className="btn btn--sm" disabled={idx === timeline.clips.length - 1 || mutationBusy} onClick={() => void reorderClip(idx, idx + 1)} aria-label={`下移镜头 ${idx + 1}`}>↓</button>
                        <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void removeClip(clip.slotId)}>移除</button>
                      </div>
                    </div>
                  ))}
                  {!timeline.clips.length && <p className="media-asset-player__status">尚未添加镜头槽位。添加视频节点或手动新增槽位后即可排序与裁剪。</p>}
                </div>

                <h3 className="canvas-workflow__section-title">
                  <span>音轨轨道（旁白与背景音）</span>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => bgmInputRef.current?.click()} data-testid="import-bgm-button">+ 导入背景音</button>
                </h3>

                <div className="canvas-workflow__timeline-list" data-testid="timeline-audio-list">
                  {timeline.audioTracks.map((track, idx) => (
                    <div key={track.trackId} className="canvas-workflow__timeline-item" data-timeline-track-id={track.trackId}>
                      <span className="canvas-workflow__badge">{track.role === 'bgm' ? '背景音' : '旁白'}</span>
                      <select
                        aria-label={`音轨 ${idx + 1} 来源`}
                        value={track.nodeId ? `node:${track.nodeId}` : track.assetId ? `asset:${track.assetId}` : ''}
                        onChange={e => {
                          const val = e.currentTarget.value
                          const nodeId = val.startsWith('node:') ? val.slice(5) : undefined
                          const assetId = nodeId ? nodes.find(n => n.id === nodeId)?.assetId ?? '' : val.startsWith('asset:') ? val.slice(6) : ''
                          updateAudioTrack(track.trackId, { nodeId, assetId })
                        }}
                      >
                        <option value="">-- 选择旁白节点或音频资产 --</option>
                        {nodes.filter(n => n.kind === 'narration').map(n => (
                          <option key={n.id} value={`node:${n.id}`}>节点：{n.label}{n.assetId ? '（已生成）' : '（未生成）'}</option>
                        ))}
                        {audioAssets.map(a => (
                          <option key={a.assetId} value={`asset:${a.assetId}`}>资产：{a.name}</option>
                        ))}
                      </select>
                      <label className="canvas-workflow__compact-input">
                        <span>偏移(ms)</span>
                        <input
                          type="number"
                          min={0}
                          step={100}
                          value={track.offsetMs ?? 0}
                          onChange={e => updateAudioTrack(track.trackId, { offsetMs: Math.max(0, Number(e.currentTarget.value) || 0) })}
                        />
                      </label>
                      <label className="canvas-workflow__compact-input">
                        <span>入点(ms)</span>
                        <input
                          type="number"
                          min={0}
                          step={100}
                          value={track.trimStartMs ?? 0}
                          onChange={e => updateAudioTrack(track.trackId, { trimStartMs: Math.max(0, Number(e.currentTarget.value) || 0) })}
                        />
                      </label>
                      <label className="canvas-workflow__compact-input">
                        <span>出点(ms)</span>
                        <input
                          type="number"
                          min={0}
                          step={100}
                          placeholder="全长"
                          value={track.trimEndMs ?? ''}
                          onChange={e => updateAudioTrack(track.trackId, { trimEndMs: e.currentTarget.value === '' ? undefined : Math.max(0, Number(e.currentTarget.value) || 0) })}
                        />
                      </label>
                      <label className="canvas-workflow__compact-input">
                        <span>音量</span>
                        <input
                          type="number"
                          min={0}
                          max={2}
                          step={0.1}
                          value={track.volume ?? 1}
                          onChange={e => updateAudioTrack(track.trackId, { volume: Math.min(2, Math.max(0, Number(e.currentTarget.value) || 0)) })}
                        />
                      </label>
                      <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void removeAudioTrack(track.trackId)}>移除</button>
                    </div>
                  ))}
                  {!timeline.audioTracks.length && <p className="media-asset-player__status">暂无音轨。可添加旁白节点或导入本地背景音乐。</p>}
                </div>
              </fieldset>}
            </div>

            <div className="canvas-workflow__panel" role="tabpanel" id={`${tabId}-panel-exports`} aria-labelledby={`${tabId}-tab-exports`} hidden={tab !== 'exports'}>
              {tab === 'exports' && <>
                <h3 className="canvas-workflow__section-title">
                  <span>已导出成片</span>
                  <span>共 {exportAssets.length} 部</span>
                </h3>
                {exportAssets.length === 0 ? (
                  <div className="canvas-workflow__empty-card">
                    <span>尚未导出成片。在「时间线」配置镜头并点击「导出 MP4 成片」后将显示在这里。</span>
                  </div>
                ) : (
                  exportAssets.map(asset => (
                    <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} active={open} positions={positions} />
                  ))
                )}

                {otherAssets.length > 0 && (
                  <>
                    <h3 className="canvas-workflow__section-title">
                      <span>本会话其它已归档媒体资产</span>
                      <span>共 {otherAssets.length} 项</span>
                    </h3>
                    {otherAssets.map(asset => (
                      <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} active={open} positions={positions} compact />
                    ))}
                  </>
                )}
              </>}
            </div>
          </>
        )}
      </div>
    </section>
  )
}
