import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type JSX } from 'react'
import {
  isAudioTranscriptionModel,
  isAudioTtsModel,
  isChatModel,
  isImageModel,
  isVideoModel,
  VIDEO_OPERATION_CONSTRAINTS,
  type AudioMediaConfig,
  type VideoMediaConfig,
  type VideoOperation
} from '@shared/model-kind'
import { useApp } from '@renderer/core/app-context'
import {
  resolveAudioTranscriptionDelegate,
  resolveAudioTtsDelegate,
  resolveVideoDelegate
} from '@renderer/core/engine/image-delegate'
import { formatMediaExtraParams, parseMediaExtraParams } from '@renderer/core/engine/model-form'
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
import { Spinner } from '@renderer/ui/ui-primitives'
import { MediaAssetPlayer } from '../artifacts/MediaAssetPlayer'
import type { CanvasImage } from './canvas-board'
import './canvas-media-workflow.css'

export interface CanvasMediaWorkflowProps {
  sessionId: string
  canvasImages: readonly CanvasImage[]
  pendingImport?: CanvasImage | null
  onConsumedImport?: () => void
  onClose: () => void
}

const NODE_KIND_LABELS: Record<MediaNodeKind, string> = {
  storyboard: '分镜',
  image: '静帧',
  video: '视频镜头',
  narration: '旁白配音',
  transcription: '音频转写',
  film: '成片合成',
}

const NODE_STATUS_LABELS: Record<NonNullable<MediaGraphNode['status']>, string> = {
  idle: '待执行',
  running: '执行中',
  succeeded: '已生成',
  failed: '失败',
  needs_reconcile: '待核对',
  cancelled: '已取消',
}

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

function notifyMediaAssetsUpdated(sessionId: string): void {
  window.dispatchEvent(new CustomEvent('aether:media-assets-updated', { detail: { sessionId } }))
}

export function CanvasMediaWorkflow({
  sessionId,
  canvasImages,
  pendingImport,
  onConsumedImport,
  onClose
}: CanvasMediaWorkflowProps): JSX.Element {
  const { settings } = useApp()
  const storage = useSyncExternalStore(subscribeEngineSource, getEngineStorageKey)
  const { models, loaded: modelsLoaded } = useModels()
  const chatModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isChatModel(m)), [models])
  const imageModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isImageModel(m)), [models])
  const videoModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isVideoModel(m)), [models])
  const ttsModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isAudioTtsModel(m)), [models])
  const transcriptionModels = useMemo(() => models.filter(m => m.isEnabled && isSelectableModel(m) && isAudioTranscriptionModel(m)), [models])

  const [tab, setTab] = useState<'graph' | 'timeline' | 'exports'>('graph')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null)
  const [busyJobId, setBusyJobId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')
  const [caps, setCaps] = useState<MediaCapabilities | null>(null)
  const [ffmpeg, setFfmpeg] = useState<FfmpegCapabilities | null>(null)
  const [ffmpegInstalling, setFfmpegInstalling] = useState(false)
  const [ffmpegChecking, setFfmpegChecking] = useState(false)
  const [ffmpegProgress, setFfmpegProgress] = useState<FfmpegInstallProgress | null>(null)
  const [ffmpegActionError, setFfmpegActionError] = useState('')
  const [graph, setGraph] = useState<SessionMediaGraph | null>(null)
  const [assets, setAssets] = useState<MediaAssetRecord[]>([])
  const [jobs, setJobs] = useState<MediaJobRecord[]>([])
  const [reconcileInputs, setReconcileInputs] = useState<Record<string, string>>({})
  const [nodeExtraDrafts, setNodeExtraDrafts] = useState<Record<string, string>>({})
  const [nodeExtraErrors, setNodeExtraErrors] = useState<Record<string, string>>({})
  const [dragClipIdx, setDragClipIdx] = useState<number | null>(null)
  const [dragOverClipIdx, setDragOverClipIdx] = useState<number | null>(null)
  const graphRef = useRef<SessionMediaGraph | null>(null)
  graphRef.current = graph
  const mountedRef = useRef(true)
  const mutationBusy = saving || !!busyNodeId || !!busyJobId || exporting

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
    const source = getEngineSource()
    setFfmpegChecking(true)
    setFfmpegActionError('')
    try {
      const ff = await getMediaExportCapabilities()
      if (!mountedRef.current || source !== getEngineSource()) return null
      setFfmpeg(ff)
      if (showToast) {
        if (ff.available) toast.info(`FFmpeg 已就绪（编码器：${ff.videoEncoder || 'H.264'}）`)
        else toast.warning('仍未检测到可用的 FFmpeg，可点击「一键安装 FFmpeg」或选择已有目录。')
      }
      return ff
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重新检测 FFmpeg 失败'
      if (mountedRef.current && source === getEngineSource()) {
        setFfmpegActionError(msg)
        if (showToast) toast.warning(msg)
      }
      return null
    } finally {
      if (mountedRef.current && source === getEngineSource()) setFfmpegChecking(false)
    }
  }, [])

  const handleInstallFfmpeg = useCallback(async (): Promise<void> => {
    if (ffmpegInstalling || isRemoteEngine()) return
    setFfmpegInstalling(true)
    setFfmpegActionError('')
    setFfmpegProgress({ stage: 'starting', message: '准备下载 FFmpeg（含 H.264 / AAC 编码器）…', percent: 0 })
    try {
      const res = await installDesktopFfmpeg()
      if (!mountedRef.current) return
      if (res.ok) {
        setFfmpegProgress(null)
        const ff = await recheckFfmpegCapabilities(false)
        if (!mountedRef.current) return
        if (ff?.available) {
          toast.info(res.message || 'FFmpeg 安装完成，已可直接导出 MP4。')
        } else {
          setFfmpegActionError('已安装 FFmpeg，但当前引擎未能识别，请点击「重新检测」。')
          toast.warning('已安装 FFmpeg，但当前引擎未能识别，请点击「重新检测」。')
        }
      } else if (res.cancelled) {
        setFfmpegProgress(null)
        toast.info('已取消 FFmpeg 安装。')
      } else {
        setFfmpegProgress(null)
        setFfmpegActionError(res.message || '安装 FFmpeg 失败。')
        toast.warning(res.message || '安装 FFmpeg 失败。')
      }
    } catch (err) {
      if (!mountedRef.current) return
      const msg = err instanceof Error ? err.message : '安装 FFmpeg 失败。'
      setFfmpegProgress(null)
      setFfmpegActionError(msg)
      toast.warning(msg)
    } finally {
      if (mountedRef.current) setFfmpegInstalling(false)
    }
  }, [ffmpegInstalling, recheckFfmpegCapabilities])

  const handleCancelFfmpegInstall = useCallback(async (): Promise<void> => {
    try {
      await cancelDesktopFfmpegInstall()
    } catch {
      // ignore cancel errors
    }
  }, [])

  const handlePickFfmpegDirectory = useCallback(async (): Promise<void> => {
    if (ffmpegInstalling || ffmpegChecking || isRemoteEngine()) return
    setFfmpegChecking(true)
    setFfmpegActionError('')
    try {
      const res = await pickDesktopFfmpegDirectory()
      if (!mountedRef.current) return
      if (res.configured) {
        const ff = await getMediaExportCapabilities()
        if (!mountedRef.current) return
        setFfmpeg(ff)
        if (ff.available) {
          toast.info(res.message || '已配置本机 FFmpeg，可直接导出 MP4。')
        } else {
          setFfmpegActionError('已保存路径，但当前引擎未能通过检测，请点击「重新检测」。')
        }
      } else if (!res.cancelled) {
        setFfmpegActionError(res.message)
        toast.warning(res.message)
      }
    } catch (err) {
      if (!mountedRef.current) return
      const msg = err instanceof Error ? err.message : '选择 FFmpeg 目录失败。'
      setFfmpegActionError(msg)
      toast.warning(msg)
    } finally {
      if (mountedRef.current) setFfmpegChecking(false)
    }
  }, [ffmpegChecking, ffmpegInstalling])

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
  const [uploadTargetNodeId, setUploadTargetNodeId] = useState<string | null>(null)

  const assetMap = useMemo(() => new Map(assets.map(a => [a.assetId, a])), [assets])
  const exportAssets = useMemo(() => assets.filter(a => a.kind === 'video' && a.role === 'export'), [assets])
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

  const refresh = useCallback(async (): Promise<void> => {
    const source = getEngineSource()
    setLoading(true)
    setError('')
    try {
      const capabilities = await getMediaCapabilities()
      if (!mountedRef.current || source !== getEngineSource()) return
      setCaps(capabilities)
      if (!capabilities.mediaGraph) {
        setLoading(false)
        return
      }
      const [g, list, jobList, ff] = await Promise.all([
        getMediaGraph(sessionId),
        listMediaAssets(sessionId),
        capabilities.mediaJobs ? listMediaJobs(sessionId).catch(() => []) : Promise.resolve([]),
        capabilities.mediaExport ? getMediaExportCapabilities().catch(() => null) : Promise.resolve(null),
      ])
      if (!mountedRef.current || source !== getEngineSource()) return
      setGraph(g)
      setAssets(list)
      setJobs(jobList)
      setFfmpeg(ff)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) setError(err instanceof Error ? err.message : '读取短片工作流失败')
    } finally {
      if (mountedRef.current && source === getEngineSource()) setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const persistGraph = useCallback(async (
    nextNodes: MediaGraphNode[],
    nextEdges: MediaGraphEdge[],
    nextTimeline: MediaTimelineState,
    expectedRevision?: number
  ): Promise<SessionMediaGraph | null> => {
    const source = getEngineSource()
    setSaving(true)
    setError('')
    try {
      const saved = await saveMediaGraph(sessionId, {
        expectedRevision: expectedRevision ?? graphRef.current?.revision,
        nodes: nextNodes,
        edges: nextEdges,
        timeline: nextTimeline,
      })
      if (!mountedRef.current || source !== getEngineSource()) return null
      setGraph(saved)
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
  }, [sessionId])

  // Import a canvas image node into the media workflow when triggered from the canvas context menu
  useEffect(() => {
    if (!pendingImport || !graph || !caps?.mediaGraph) return
    const item = pendingImport.result.items[0]
    const source = getEngineSource()
    onConsumedImport?.()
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
      }
    })()
  }, [pendingImport, graph, caps?.mediaGraph, sessionId, onConsumedImport, persistGraph])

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
      label: `${NODE_KIND_LABELS[kind]} ${count}`,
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

  const updateNode = (nodeId: string, patch: Partial<MediaGraphNode>): void => {
    if (!graph) return
    setGraph({
      ...graph,
      nodes: graph.nodes.map(n => n.id === nodeId ? { ...n, ...patch } : n),
    })
  }

  const updateNodeParam = (nodeId: string, key: string, value: unknown): void => {
    if (!graph) return
    setGraph({
      ...graph,
      nodes: graph.nodes.map(n => {
        if (n.id !== nodeId) return n
        const nextParams = { ...(n.params ?? {}) }
        if (value === undefined || value === '') delete nextParams[key]
        else nextParams[key] = value
        return { ...n, params: Object.keys(nextParams).length ? nextParams : undefined }
      }),
    })
  }

  const updateNodeExtraParamsDraft = (nodeId: string, raw: string): void => {
    setNodeExtraDrafts(prev => ({ ...prev, [nodeId]: raw }))
    try {
      const parsed = parseMediaExtraParams(raw)
      setNodeExtraErrors(prev => {
        if (!prev[nodeId]) return prev
        const next = { ...prev }
        delete next[nodeId]
        return next
      })
      updateNodeParam(nodeId, 'extraParams', parsed)
    } catch (err) {
      setNodeExtraErrors(prev => ({ ...prev, [nodeId]: err instanceof Error ? err.message : 'JSON 格式无效' }))
    }
  }

  const resolveNodesWithExtraParams = (currentNodes: MediaGraphNode[]): MediaGraphNode[] | null => {
    const errors: Record<string, string> = {}
    const resolved = currentNodes.map(node => {
      if (!(node.id in nodeExtraDrafts)) return node
      const raw = nodeExtraDrafts[node.id]
      try {
        const parsed = parseMediaExtraParams(raw)
        const nextParams = { ...(node.params ?? {}) }
        if (parsed) nextParams.extraParams = parsed
        else delete nextParams.extraParams
        return { ...node, params: Object.keys(nextParams).length ? nextParams : undefined }
      } catch (err) {
        errors[node.id] = err instanceof Error ? err.message : '自定义额外参数 JSON 格式无效'
        return node
      }
    })
    if (Object.keys(errors).length) {
      setNodeExtraErrors(prev => ({ ...prev, ...errors }))
      const firstErr = Object.values(errors)[0]
      setError(firstErr)
      toast.warning(firstErr)
      return null
    }
    return resolved
  }

  const commitCurrentGraph = async (): Promise<void> => {
    if (!graph || mutationBusy) return
    const resolvedNodes = resolveNodesWithExtraParams(graph.nodes)
    if (!resolvedNodes) return
    await persistGraph(resolvedNodes, graph.edges, graph.timeline)
  }

  const removeNode = async (nodeId: string): Promise<void> => {
    if (!graph || mutationBusy) return
    const nextNodes = graph.nodes.filter(n => n.id !== nodeId)
    const nextEdges = graph.edges.filter(e => e.fromNodeId !== nodeId && e.toNodeId !== nodeId)
    const nextTimeline: MediaTimelineState = {
      ...graph.timeline,
      clips: graph.timeline.clips.filter(c => c.nodeId !== nodeId),
      audioTracks: graph.timeline.audioTracks.filter(t => t.nodeId !== nodeId),
    }
    const saved = await persistGraph(nextNodes, nextEdges, nextTimeline)
    if (saved) {
      if (fromNodeId === nodeId) { setFromNodeId(''); setFromPort('') }
      if (toNodeId === nodeId) { setToNodeId(''); setToPort('') }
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

  const importCanvasImageForNode = async (nodeId: string, canvasImage: CanvasImage): Promise<void> => {
    if (!graph || mutationBusy) return
    const source = getEngineSource()
    try {
      const item = canvasImage.result.items[0]
      const imported = await importResultAssetToMedia(sessionId, canvasImage.result.runId, item.assetId)
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(prev => prev.some(a => a.assetId === imported.assetId) ? prev : [imported, ...prev])
      const latest = graphRef.current
      if (!latest) return
      const nextNodes = latest.nodes.map(n => n.id === nodeId ? { ...n, assetId: imported.assetId, status: 'succeeded' as const } : n)
      await persistGraph(nextNodes, latest.edges, latest.timeline, latest.revision)
      toast.info(`已绑定静帧：${item.name}`)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '导入画布图片失败')
    }
  }

  const handleImageUpload = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    const targetNode = uploadTargetNodeId
    if (!file || !graph || !targetNode || mutationBusy) return
    const source = getEngineSource()
    try {
      const uploaded = await uploadMediaAsset(sessionId, 'image', file, 'uploaded')
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(prev => [uploaded, ...prev])
      const latest = graphRef.current
      if (!latest) return
      const nextNodes = latest.nodes.map(n => n.id === targetNode ? { ...n, assetId: uploaded.assetId, status: 'succeeded' as const } : n)
      await persistGraph(nextNodes, latest.edges, latest.timeline, latest.revision)
      toast.info(`已上传静帧：${file.name}`)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '上传图片失败')
    } finally {
      if (mountedRef.current) setUploadTargetNodeId(null)
    }
  }

  const handleBgmUpload = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !graph || mutationBusy) return
    const source = getEngineSource()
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
      await persistGraph(latest.nodes, latest.edges, nextTimeline, latest.revision)
      notifyMediaAssetsUpdated(sessionId)
      toast.info(`已导入背景音：${file.name}`)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) toast.warning(err instanceof Error ? err.message : '导入背景音失败')
    }
  }

  const runNode = async (nodeId: string, force = false): Promise<void> => {
    if (!graph || mutationBusy) return
    const targetNode = graph.nodes.find(n => n.id === nodeId)
    if (
      targetNode &&
      (targetNode.kind === 'video' || targetNode.kind === 'narration' || targetNode.kind === 'film') &&
      ffmpeg &&
      !ffmpeg.available
    ) {
      if (targetNode.kind === 'film') {
        const msg = `当前主机 FFmpeg/FFprobe 未就绪（${ffmpeg.missingReasons.join('；')}），无法导出 MP4 成片。`
        setError(msg)
        toast.warning(msg)
        return
      }
      const proceed = await confirmDialog({
        title: 'FFmpeg 未就绪，仍要发起付费媒体生成？',
        body: `本机尚未配置可用的 FFmpeg/FFprobe（${ffmpeg.missingReasons.join('；')}），生成出的片段暂时无法合成 MP4 成片。确认要继续调用供应商生成吗？`,
        confirmText: '继续生成',
      })
      if (!proceed) return
    }
    const resolvedNodes = resolveNodesWithExtraParams(graph.nodes)
    if (!resolvedNodes) return
    const source = getEngineSource()
    setBusyNodeId(nodeId)
    setError('')
    try {
      const saved = await persistGraph(resolvedNodes, graph.edges, graph.timeline)
      if (!saved || !mountedRef.current || source !== getEngineSource()) return
      const res = await executeMediaGraphNode(sessionId, nodeId, { force, waitForCompletion: true })
      if (!mountedRef.current || source !== getEngineSource()) return
      setGraph(res.graph)
      const [refreshedAssets, refreshedJobs] = await Promise.all([
        listMediaAssets(sessionId),
        caps?.mediaJobs ? listMediaJobs(sessionId).catch(() => jobs) : Promise.resolve(jobs),
      ])
      if (!mountedRef.current || source !== getEngineSource()) return
      setAssets(refreshedAssets)
      setJobs(refreshedJobs)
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
        void Promise.all([
          getMediaGraph(sessionId).catch(() => null),
          caps?.mediaJobs ? listMediaJobs(sessionId).catch(() => null) : Promise.resolve(null),
        ]).then(([g, jl]) => {
          if (!mountedRef.current || source !== getEngineSource()) return
          if (g) setGraph(g)
          if (jl) setJobs(jl)
        })
      }
    } finally {
      if (mountedRef.current && source === getEngineSource()) setBusyNodeId(null)
    }
  }

  const handleCancelJob = async (jobId: string): Promise<void> => {
    if (mutationBusy) return
    const source = getEngineSource()
    setBusyJobId(jobId)
    try {
      const updated = await cancelMediaJob(sessionId, jobId)
      if (!mountedRef.current || source !== getEngineSource()) return
      setJobs(prev => prev.map(j => j.jobId === jobId ? updated : j))
      toast.info(updated.status === 'cancelled'
        ? '作业已停止。'
        : '已向供应商发送取消请求（运行中的任务可能仍会计费，状态将在确认后更新）。')
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) {
        toast.warning(err instanceof Error ? err.message : '取消作业失败')
      }
    } finally {
      if (mountedRef.current && source === getEngineSource()) setBusyJobId(null)
    }
  }

  const handleReconcileJob = async (
    jobId: string,
    action: 'resume_with_request_id' | 'mark_failed' | 'mark_cancelled'
  ): Promise<void> => {
    if (mutationBusy) return
    const requestId = reconcileInputs[jobId]?.trim()
    if (action === 'resume_with_request_id' && !requestId) {
      toast.warning('请先填写从供应商控制台核对到的 request_id。')
      return
    }
    const source = getEngineSource()
    setBusyJobId(jobId)
    try {
      const updated = await reconcileMediaJob(sessionId, jobId, {
        action,
        ...(requestId ? { requestId } : {}),
      })
      if (!mountedRef.current || source !== getEngineSource()) return
      setJobs(prev => prev.map(j => j.jobId === jobId ? updated : j))
      toast.info(action === 'resume_with_request_id' ? '已绑定上游请求 ID，正在续查状态。' : '已更新待核对作业状态。')
      const refreshedGraph = await getMediaGraph(sessionId).catch(() => null)
      if (refreshedGraph && mountedRef.current && source === getEngineSource()) setGraph(refreshedGraph)
    } catch (err) {
      if (mountedRef.current && source === getEngineSource()) {
        toast.warning(err instanceof Error ? err.message : '核对作业失败')
      }
    } finally {
      if (mountedRef.current && source === getEngineSource()) setBusyJobId(null)
    }
  }

  const updateTimeline = (updater: (prev: MediaTimelineState) => MediaTimelineState): void => {
    if (!graph) return
    setGraph({ ...graph, timeline: updater(graph.timeline) })
  }

  const reorderClip = async (fromIdx: number, toIdx: number): Promise<void> => {
    if (!graph || mutationBusy || fromIdx === toIdx) return
    if (fromIdx < 0 || toIdx < 0 || fromIdx >= graph.timeline.clips.length || toIdx >= graph.timeline.clips.length) return
    const nextClips = [...graph.timeline.clips]
    const [moved] = nextClips.splice(fromIdx, 1)
    nextClips.splice(toIdx, 0, moved)
    await persistGraph(graph.nodes, graph.edges, { ...graph.timeline, clips: nextClips })
  }

  const moveClip = async (index: number, delta: -1 | 1): Promise<void> => {
    await reorderClip(index, index + delta)
  }

  const removeClip = async (slotId: string): Promise<void> => {
    if (!graph || mutationBusy) return
    await persistGraph(graph.nodes, graph.edges, {
      ...graph.timeline,
      clips: graph.timeline.clips.filter(c => c.slotId !== slotId),
    })
  }

  const addClipSlot = async (nodeId?: string, assetId = ''): Promise<void> => {
    if (!graph || mutationBusy) return
    const slot: TimelineClipSlot = { slotId: nextId('slot'), ...(nodeId ? { nodeId } : {}), assetId }
    await persistGraph(graph.nodes, graph.edges, { ...graph.timeline, clips: [...graph.timeline.clips, slot] })
  }

  const removeAudioTrack = async (trackId: string): Promise<void> => {
    if (!graph || mutationBusy) return
    await persistGraph(graph.nodes, graph.edges, {
      ...graph.timeline,
      audioTracks: graph.timeline.audioTracks.filter(t => t.trackId !== trackId),
    })
  }

  const runExport = async (): Promise<void> => {
    if (!graph || mutationBusy) return
    const source = getEngineSource()
    setExporting(true)
    setError('')
    try {
      const saved = await persistGraph(graph.nodes, graph.edges, graph.timeline)
      if (!saved || !mountedRef.current || source !== getEngineSource()) return
      const resolvedClips = saved.timeline.clips.map(slot => {
        const node = slot.nodeId ? saved.nodes.find(n => n.id === slot.nodeId) : undefined
        return { ...slot, assetId: node?.assetId || slot.assetId }
      })
      const missingClip = resolvedClips.find(slot => !slot.assetId)
      if (missingClip) {
        const msg = '存在尚未生成或未选择视频的镜头槽位，请先执行对应视频节点或移除空槽位。'
        setError(msg)
        toast.warning(msg)
        return
      }
      const resolvedAudio = saved.timeline.audioTracks.map(track => {
        const node = track.nodeId ? saved.nodes.find(n => n.id === track.nodeId) : undefined
        return { ...track, assetId: node?.assetId || track.assetId }
      })
      const missingTrack = resolvedAudio.find(track => !track.assetId)
      if (missingTrack) {
        const msg = '存在尚未生成或未选择音频的音轨，请先执行旁白节点或移除空音轨。'
        setError(msg)
        toast.warning(msg)
        return
      }
      const result = await exportMediaTimeline(sessionId, {
        ...saved.timeline,
        clips: resolvedClips,
        audioTracks: resolvedAudio,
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

  const nodeLabel = (id: string): string => nodes.find(n => n.id === id)?.label ?? id

  const missingEngineCaps = useMemo(() => {
    if (!caps) return []
    const missing: string[] = []
    if (!caps.mediaJobs) missing.push('媒体作业接口')
    if (!caps.mediaAssetsStream) missing.push('Range 流式播放接口')
    if (!caps.mediaExport) missing.push('FFmpeg 导出接口')
    return missing
  }, [caps])

  return (
    <section className="canvas-workflow" aria-label="画布短片工作流" data-testid="canvas-media-workflow">
      <header className="canvas-workflow__header">
        <div className="canvas-workflow__header-title">
          <Icon name="sparkles" size={15} />
          <strong>短片执行图与时间线</strong>
          {graph && <span className="canvas-workflow__badge">修订 r{graph.revision}</span>}
          {ffmpeg && (
            <span
              className={`canvas-workflow__badge ${ffmpeg.available ? 'canvas-workflow__badge--ok' : 'canvas-workflow__badge--warn'}`}
              title={ffmpeg.available ? `${ffmpeg.ffmpegPath} (${ffmpeg.ffmpegVersion ?? ''})` : ffmpeg.missingReasons.join('；')}
              data-testid="ffmpeg-capability-badge"
            >
              {ffmpeg.available ? `FFmpeg 就绪 (${ffmpeg.videoEncoder || 'H.264'}/AAC)` : 'FFmpeg 未就绪'}
            </span>
          )}
        </div>
        <div className="canvas-workflow__tabs" role="tablist" aria-label="短片工作流视图">
          <button type="button" role="tab" aria-selected={tab === 'graph'} className={`canvas-workflow__tab${tab === 'graph' ? ' is-active' : ''}`} onClick={() => setTab('graph')} data-testid="workflow-tab-graph">
            执行图 ({nodes.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'timeline'} className={`canvas-workflow__tab${tab === 'timeline' ? ' is-active' : ''}`} onClick={() => setTab('timeline')} data-testid="workflow-tab-timeline">
            时间线 ({timeline.clips.length} 镜)
          </button>
          <button type="button" role="tab" aria-selected={tab === 'exports'} className={`canvas-workflow__tab${tab === 'exports' ? ' is-active' : ''}`} onClick={() => setTab('exports')} data-testid="workflow-tab-exports">
            成片与资产 ({exportAssets.length})
          </button>
        </div>
        <button type="button" className="btn btn--sm" onClick={onClose} aria-label="关闭短片工作流">
          <Icon name="close" size={14} />
        </button>
      </header>

      <input ref={imageInputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={e => void handleImageUpload(e)} />
      <input ref={bgmInputRef} type="file" accept="audio/mpeg,audio/wav,audio/mp4,audio/ogg,audio/aac,.mp3,.wav,.m4a,.ogg" hidden onChange={e => void handleBgmUpload(e)} />

      <div className="canvas-workflow__body">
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

            {ffmpeg && !ffmpeg.available && (
              <div className="canvas-workflow__banner canvas-workflow__banner--warn canvas-workflow__ffmpeg-banner" role="status" data-testid="ffmpeg-setup-banner">
                <div className="canvas-workflow__ffmpeg-info">
                  {isRemoteEngine() ? (
                    <span>当前连接的是远端引擎，导出 MP4 需要远端主机安装 FFmpeg 与 FFprobe（含 H.264 / AAC 编码器）。请在远端主机配置后点击「重新检测」。</span>
                  ) : (
                    <span>导出 MP4 需要本机视频合成组件（FFmpeg，含 H.264 / AAC 编码器）。点击「一键安装 FFmpeg」即可自动下载并配置，无需手动改环境变量或重启应用。</span>
                  )}
                  {ffmpeg.missingReasons.length > 0 && (
                    <span className="canvas-workflow__ffmpeg-detail">当前检测结果：{ffmpeg.missingReasons.join('；')}</span>
                  )}
                </div>

                {ffmpegInstalling ? (
                  <div className="canvas-workflow__ffmpeg-progress" data-testid="ffmpeg-install-progress">
                    <div className="canvas-workflow__ffmpeg-progress-row">
                      <span className="canvas-workflow__ffmpeg-progress-text">
                        <Spinner size={13} />
                        {ffmpegProgress?.message || '正在安装 FFmpeg…'}
                      </span>
                      {typeof ffmpegProgress?.percent === 'number' && (
                        <span className="canvas-workflow__ffmpeg-progress-pct">{ffmpegProgress.percent}%</span>
                      )}
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => void handleCancelFfmpegInstall()}
                        data-testid="ffmpeg-cancel-install"
                      >
                        取消安装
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
                          disabled={ffmpegChecking}
                          onClick={() => void handleInstallFfmpeg()}
                          data-testid="ffmpeg-one-click-install"
                        >
                          一键安装 FFmpeg
                        </button>
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={ffmpegChecking}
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
                      disabled={ffmpegChecking}
                      onClick={() => void recheckFfmpegCapabilities(true)}
                      data-testid="ffmpeg-recheck"
                    >
                      {ffmpegChecking ? '检测中…' : '重新检测'}
                    </button>
                  </div>
                )}

                {ffmpegActionError && (
                  <div className="canvas-workflow__ffmpeg-error" role="alert" data-testid="ffmpeg-install-error">
                    {ffmpegActionError}
                  </div>
                )}
              </div>
            )}

            {reconcileJobs.length > 0 && (
              <div className="canvas-workflow__reconcile-card" role="alert" data-testid="reconcile-jobs-panel">
                <strong>存在 {reconcileJobs.length} 个待人工核对的媒体作业（禁止自动重发以防重复计费）</strong>
                {reconcileJobs.map(job => (
                  <div key={job.jobId} className="canvas-workflow__row">
                    <span>作业 {job.jobId}（{job.operation}）：{job.errorMessage || '提交回执丢失'}</span>
                    <input
                      className="field__input"
                      aria-label={`作业 ${job.jobId} 上游 request_id`}
                      placeholder="粘贴供应商 request_id 以续查"
                      value={reconcileInputs[job.jobId] ?? ''}
                      onChange={e => setReconcileInputs(prev => ({ ...prev, [job.jobId]: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="btn btn--sm btn--primary"
                      disabled={mutationBusy}
                      onClick={() => void handleReconcileJob(job.jobId, 'resume_with_request_id')}
                    >
                      续查状态
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={mutationBusy}
                      onClick={() => void handleReconcileJob(job.jobId, 'mark_failed')}
                    >
                      确认失败
                    </button>
                  </div>
                ))}
              </div>
            )}

            {activeJobs.length > 0 && (
              <div className="canvas-workflow__banner" role="status" data-testid="active-media-jobs-panel">
                <div className="canvas-workflow__row">
                  <span>进行中作业（{activeJobs.length}）：</span>
                  {activeJobs.map(job => (
                    <span key={job.jobId} className="canvas-workflow__row">
                      <span className="canvas-workflow__badge">
                        {job.operation} · {JOB_STATUS_LABELS[job.status]}
                      </span>
                      {job.status !== 'cancel_requested' && (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={mutationBusy}
                          onClick={() => void handleCancelJob(job.jobId)}
                        >
                          取消作业
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                <button type="button" className="btn btn--sm" disabled={loading} onClick={() => void refresh()}>刷新状态</button>
              </div>
            )}

            {error && <div className="canvas-workflow__error" role="alert">{error}</div>}

            {tab === 'graph' && (
              <>
                <div className="canvas-workflow__toolbar">
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('storyboard')} data-testid="add-node-storyboard">+ 分镜</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('image')} data-testid="add-node-image">+ 静帧</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('video')} data-testid="add-node-video">+ 视频镜头</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('narration')} data-testid="add-node-narration">+ 旁白配音</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('transcription')} data-testid="add-node-transcription">+ 音频转写</button>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void addNode('film')} data-testid="add-node-film">+ 成片节点</button>
                  <button type="button" className="btn btn--sm btn--primary" disabled={mutationBusy} onClick={() => void commitCurrentGraph()} data-testid="save-media-graph">
                    {saving ? <Spinner size={12} /> : null} 保存执行图
                  </button>
                </div>

                <h3 className="canvas-workflow__section-title">
                  <span>可执行节点（仅连线驱动执行，与画布只读来源线分离）</span>
                  <span>共 {nodes.length} 个节点</span>
                </h3>

                <div className="canvas-workflow__nodes">
                  {nodes.map(node => {
                    const boundAsset = node.assetId ? assetMap.get(node.assetId) : undefined
                    const running = busyNodeId === node.id
                    const nodeVideoOp = (node.operation as VideoOperation | undefined) ?? 'image-to-video'
                    const videoConstraints = VIDEO_OPERATION_CONSTRAINTS[nodeVideoOp] ?? VIDEO_OPERATION_CONSTRAINTS['image-to-video']
                    const canRunNode =
                      node.kind === 'video' ||
                      node.kind === 'narration' ||
                      node.kind === 'transcription' ||
                      node.kind === 'film' ||
                      (node.kind === 'storyboard' && Boolean(node.modelRecordId)) ||
                      (node.kind === 'image' && Boolean(node.modelRecordId))
                    return (
                      <article
                        key={node.id}
                        className={`canvas-workflow__node${node.stale ? ' is-stale' : ''}`}
                        data-workflow-node-id={node.id}
                        data-workflow-node-kind={node.kind}
                        data-workflow-node-stale={node.stale ? 'true' : 'false'}
                      >
                        <div className="canvas-workflow__node-head">
                          <span className="canvas-workflow__badge">{NODE_KIND_LABELS[node.kind]}</span>
                          <input
                            aria-label="节点名称"
                            value={node.label}
                            onChange={e => updateNode(node.id, { label: e.currentTarget.value })}
                          />
                          {node.stale && <span className="canvas-workflow__badge canvas-workflow__badge--warn">已过期</span>}
                          {node.status && (
                            <span className={`canvas-workflow__badge${node.status === 'succeeded' ? ' canvas-workflow__badge--ok' : node.status === 'failed' || node.status === 'needs_reconcile' ? ' canvas-workflow__badge--danger' : ''}`}>
                              {NODE_STATUS_LABELS[node.status]}
                            </span>
                          )}
                          <button type="button" className="btn btn--sm" aria-label={`删除 ${node.label}`} disabled={mutationBusy} onClick={() => void removeNode(node.id)}>
                            <Icon name="close" size={12} />
                          </button>
                        </div>

                        {node.kind === 'storyboard' && (
                          <>
                            <div className="canvas-workflow__param-grid">
                              <label className="canvas-workflow__field">
                                <span>分镜对话模型（可选）</span>
                                <select
                                  aria-label={`${node.label} 对话模型`}
                                  value={node.modelRecordId ?? ''}
                                  onChange={e => updateNode(node.id, { modelRecordId: e.currentTarget.value || undefined })}
                                >
                                  <option value="">手动编写分镜文本</option>
                                  {chatModels.map(m => (
                                    <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                                  ))}
                                </select>
                              </label>
                              {node.modelRecordId && (
                                <label className="canvas-workflow__field">
                                  <span>生成镜头数</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={8}
                                    value={Number(node.params?.sceneCount ?? 2)}
                                    onChange={e => updateNodeParam(node.id, 'sceneCount', Math.min(8, Math.max(1, Number(e.currentTarget.value) || 2)))}
                                  />
                                </label>
                              )}
                            </div>
                            <label className="canvas-workflow__field">
                              <span>{node.modelRecordId ? '创意主题 / 要求（运行后生成结构化 JSON 分镜，解析失败会阻断下游扣费）' : '分镜文本'}</span>
                              <textarea
                                value={node.text ?? ''}
                                placeholder="描述短片主题、镜头画面、动作与旁白…"
                                onChange={e => updateNode(node.id, { text: e.currentTarget.value })}
                              />
                            </label>
                            {node.structuredOutput?.scenes?.length ? (
                              <div className="canvas-workflow__structured-preview" data-testid={`storyboard-scenes-${node.id}`}>
                                <strong>已解析 {node.structuredOutput.scenes.length} 个结构化镜头：</strong>
                                {node.structuredOutput.scenes.map(sc => (
                                  <div key={sc.index}>
                                    #{sc.index} {sc.title}：{sc.prompt}{sc.narration ? `（旁白：${sc.narration}）` : ''}
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </>
                        )}

                        {node.kind === 'image' && (
                          <div className="canvas-workflow__field">
                            <span>静帧来源（绑定已有静帧，或选择图像模型并运行生成/编辑）</span>
                            <select
                              aria-label={`${node.label} 静帧选择`}
                              value={node.assetId ?? ''}
                              onChange={e => updateNode(node.id, { assetId: e.currentTarget.value || undefined })}
                            >
                              <option value="">-- 选择已归档静帧 --</option>
                              {imageAssets.map(a => (
                                <option key={a.assetId} value={a.assetId}>{a.name}</option>
                              ))}
                            </select>
                            <div className="canvas-workflow__row">
                              <button
                                type="button"
                                className="btn btn--sm"
                                onClick={() => { setUploadTargetNodeId(node.id); imageInputRef.current?.click() }}
                              >
                                上传本地图片
                              </button>
                              {canvasImages.length > 0 && (
                                <select
                                  aria-label="从当前画布导入原图"
                                  defaultValue=""
                                  onChange={e => {
                                    const picked = canvasImages.find(ci => ci.id === e.currentTarget.value)
                                    e.currentTarget.value = ''
                                    if (picked) void importCanvasImageForNode(node.id, picked)
                                  }}
                                >
                                  <option value="">从画布原图导入…</option>
                                  {canvasImages.map(ci => (
                                    <option key={ci.id} value={ci.id}>{ci.result.items[0].name}</option>
                                  ))}
                                </select>
                              )}
                            </div>
                            <div className="canvas-workflow__param-grid">
                              <label className="canvas-workflow__field">
                                <span>图像模型（可选生成）</span>
                                <select
                                  aria-label={`${node.label} 图像模型`}
                                  value={node.modelRecordId ?? ''}
                                  onChange={e => updateNode(node.id, { modelRecordId: e.currentTarget.value || undefined })}
                                >
                                  <option value="">不自动出图（使用绑定静帧）</option>
                                  {imageModels.map(m => (
                                    <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                                  ))}
                                </select>
                              </label>
                              {node.modelRecordId && (
                                <label className="canvas-workflow__field">
                                  <span>对应分镜镜号</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={8}
                                    placeholder="可选"
                                    value={node.params?.sceneIndex ? String(node.params.sceneIndex) : ''}
                                    onChange={e => updateNodeParam(node.id, 'sceneIndex', e.currentTarget.value ? Number(e.currentTarget.value) : undefined)}
                                  />
                                </label>
                              )}
                            </div>
                            {node.modelRecordId && (
                              <>
                                <textarea
                                  aria-label={`${node.label} 图像提示词`}
                                  value={node.text ?? ''}
                                  placeholder="留空则继承上游分镜提示词；连接 base_image / reference_images 端口可做参考编辑"
                                  onChange={e => updateNode(node.id, { text: e.currentTarget.value })}
                                />
                                <div className="canvas-workflow__param-grid">
                                  <label className="canvas-workflow__field">
                                    <span>画幅覆写</span>
                                    <input
                                      aria-label={`${node.label} 画幅`}
                                      list={`wf-img-aspect-${node.id}`}
                                      placeholder="跟随模型（如 16:9）"
                                      value={(node.params?.aspectRatio as string | undefined) ?? ''}
                                      onChange={e => updateNodeParam(node.id, 'aspectRatio', e.currentTarget.value.trim() || undefined)}
                                    />
                                    <datalist id={`wf-img-aspect-${node.id}`}>
                                      <option value="1:1" />
                                      <option value="16:9" />
                                      <option value="9:16" />
                                      <option value="4:3" />
                                      <option value="3:4" />
                                      <option value="3:2" />
                                      <option value="2:3" />
                                    </datalist>
                                  </label>
                                  <label className="canvas-workflow__field">
                                    <span>尺寸覆写</span>
                                    <input
                                      aria-label={`${node.label} 尺寸`}
                                      list={`wf-img-size-${node.id}`}
                                      placeholder="跟随模型（如 1024x1024）"
                                      value={(node.params?.size as string | undefined) ?? ''}
                                      onChange={e => updateNodeParam(node.id, 'size', e.currentTarget.value.trim() || undefined)}
                                    />
                                    <datalist id={`wf-img-size-${node.id}`}>
                                      <option value="auto" />
                                      <option value="1024x1024" />
                                      <option value="1536x1024" />
                                      <option value="1024x1536" />
                                    </datalist>
                                  </label>
                                  <label className="canvas-workflow__field">
                                    <span>画质覆写</span>
                                    <input
                                      aria-label={`${node.label} 画质`}
                                      list={`wf-img-quality-${node.id}`}
                                      placeholder="跟随模型（如 high / hd）"
                                      value={(node.params?.quality as string | undefined) ?? ''}
                                      onChange={e => updateNodeParam(node.id, 'quality', e.currentTarget.value.trim() || undefined)}
                                    />
                                    <datalist id={`wf-img-quality-${node.id}`}>
                                      <option value="low" />
                                      <option value="medium" />
                                      <option value="high" />
                                      <option value="hd" />
                                      <option value="standard" />
                                    </datalist>
                                  </label>
                                  <label className="canvas-workflow__field">
                                    <span>随机种子</span>
                                    <input
                                      type="number"
                                      min={0}
                                      max={2147483647}
                                      aria-label={`${node.label} 随机种子`}
                                      placeholder="跟随模型"
                                      value={node.params?.seed !== undefined ? String(node.params.seed) : ''}
                                      onChange={e => updateNodeParam(node.id, 'seed', e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value))}
                                    />
                                  </label>
                                </div>
                                <label className="canvas-workflow__field">
                                  <span>自定义额外参数（JSON，选填）</span>
                                  <textarea
                                    aria-label={`${node.label} 自定义额外参数`}
                                    rows={2}
                                    spellCheck={false}
                                    placeholder='例如 {"style": "vivid"}'
                                    value={node.id in nodeExtraDrafts ? nodeExtraDrafts[node.id] : formatMediaExtraParams(node.params?.extraParams as Record<string, unknown> | undefined)}
                                    onChange={e => updateNodeExtraParamsDraft(node.id, e.currentTarget.value)}
                                  />
                                  {nodeExtraErrors[node.id] && <span className="canvas-workflow__error">{nodeExtraErrors[node.id]}</span>}
                                </label>
                              </>
                            )}
                          </div>
                        )}

                        {node.kind === 'video' && (
                          <>
                            <label className="canvas-workflow__field">
                              <span>镜头提示词（留空则继承上游分镜）</span>
                              <textarea
                                value={node.text ?? ''}
                                placeholder="可留空以使用连线上游的分镜文本"
                                onChange={e => updateNode(node.id, { text: e.currentTarget.value })}
                              />
                            </label>
                            <label className="canvas-workflow__field">
                              <span>视频模型</span>
                              <select
                                aria-label={`${node.label} 视频模型`}
                                value={node.modelRecordId ?? ''}
                                onChange={e => {
                                  const model = videoModels.find(m => m.id === e.currentTarget.value)
                                  updateNode(node.id, {
                                    modelRecordId: e.currentTarget.value || undefined,
                                    operation: ((model?.mediaConfig as VideoMediaConfig | null)?.operation) ?? 'image-to-video',
                                  })
                                }}
                              >
                                <option value="">-- 选择视频模型 --</option>
                                {videoModels.map(m => (
                                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                                ))}
                              </select>
                            </label>
                            <div className="canvas-workflow__param-grid">
                              <label className="canvas-workflow__field">
                                <span>任务模式</span>
                                <select
                                  aria-label={`${node.label} 视频任务`}
                                  value={nodeVideoOp}
                                  onChange={e => updateNode(node.id, { operation: e.currentTarget.value as VideoOperation })}
                                >
                                  <option value="image-to-video">图生视频</option>
                                  <option value="text-to-video">文生视频</option>
                                  <option value="first-last-frame-to-video">首尾帧生视频</option>
                                </select>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>时长覆写</span>
                                <input
                                  aria-label={`${node.label} 时长`}
                                  list={`wf-vid-duration-${node.id}`}
                                  placeholder="跟随模型（如 5s / 8s）"
                                  value={(node.params?.duration as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'duration', e.currentTarget.value.trim() || undefined)}
                                />
                                <datalist id={`wf-vid-duration-${node.id}`}>
                                  {videoConstraints.durations.map(d => (
                                    <option key={d} value={d} />
                                  ))}
                                  <option value="5s" />
                                  <option value="10s" />
                                </datalist>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>画幅覆写</span>
                                <input
                                  aria-label={`${node.label} 画幅`}
                                  list={`wf-vid-aspect-${node.id}`}
                                  placeholder="跟随模型（如 16:9 / 21:9）"
                                  value={(node.params?.aspectRatio as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'aspectRatio', e.currentTarget.value.trim() || undefined)}
                                />
                                <datalist id={`wf-vid-aspect-${node.id}`}>
                                  {videoConstraints.aspectRatios.map(a => (
                                    <option key={a} value={a} />
                                  ))}
                                  <option value="1:1" />
                                  <option value="21:9" />
                                </datalist>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>清晰度覆写</span>
                                <input
                                  aria-label={`${node.label} 清晰度`}
                                  list={`wf-vid-res-${node.id}`}
                                  placeholder="跟随模型（如 720p / 1080p）"
                                  value={(node.params?.resolution as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'resolution', e.currentTarget.value.trim() || undefined)}
                                />
                                <datalist id={`wf-vid-res-${node.id}`}>
                                  <option value="480p" />
                                  {videoConstraints.resolutions.map(r => (
                                    <option key={r} value={r} />
                                  ))}
                                </datalist>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>视频原声</span>
                                <select
                                  aria-label={`${node.label} 视频原声`}
                                  value={typeof node.params?.generateAudio === 'boolean' ? (node.params.generateAudio ? 'on' : 'off') : ''}
                                  onChange={e => updateNodeParam(node.id, 'generateAudio', e.currentTarget.value === '' ? undefined : e.currentTarget.value === 'on')}
                                >
                                  <option value="">跟随模型</option>
                                  <option value="off">关闭</option>
                                  <option value="on">开启</option>
                                </select>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>随机种子</span>
                                <input
                                  type="number"
                                  min={0}
                                  max={2147483647}
                                  aria-label={`${node.label} 随机种子`}
                                  placeholder="跟随模型"
                                  value={node.params?.seed !== undefined ? String(node.params.seed) : ''}
                                  onChange={e => updateNodeParam(node.id, 'seed', e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value))}
                                />
                              </label>
                              <label className="canvas-workflow__field">
                                <span>分镜镜号</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={8}
                                  aria-label={`${node.label} 分镜镜号`}
                                  placeholder="可选（1 起）"
                                  title="若上游是结构化分镜，可指定第几镜（1 起）"
                                  value={node.params?.sceneIndex ? String(node.params.sceneIndex) : ''}
                                  onChange={e => updateNodeParam(node.id, 'sceneIndex', e.currentTarget.value ? Number(e.currentTarget.value) : undefined)}
                                />
                              </label>
                            </div>
                            <label className="canvas-workflow__field">
                              <span>自定义额外参数（JSON，选填）</span>
                              <textarea
                                aria-label={`${node.label} 自定义额外参数`}
                                rows={2}
                                spellCheck={false}
                                placeholder='例如 {"cfg_scale": 0.7}'
                                value={node.id in nodeExtraDrafts ? nodeExtraDrafts[node.id] : formatMediaExtraParams(node.params?.extraParams as Record<string, unknown> | undefined)}
                                onChange={e => updateNodeExtraParamsDraft(node.id, e.currentTarget.value)}
                              />
                              {nodeExtraErrors[node.id] && <span className="canvas-workflow__error">{nodeExtraErrors[node.id]}</span>}
                            </label>
                          </>
                        )}

                        {node.kind === 'narration' && (
                          <>
                            <label className="canvas-workflow__field">
                              <span>旁白文案（留空则继承上游分镜）</span>
                              <textarea
                                value={node.text ?? ''}
                                placeholder="可留空以使用连线上游的分镜旁白"
                                onChange={e => updateNode(node.id, { text: e.currentTarget.value })}
                              />
                            </label>
                            <label className="canvas-workflow__field">
                              <span>音频配音模型</span>
                              <select
                                aria-label={`${node.label} 音频模型`}
                                value={node.modelRecordId ?? ''}
                                onChange={e => {
                                  const model = ttsModels.find(m => m.id === e.currentTarget.value)
                                  updateNode(node.id, {
                                    modelRecordId: e.currentTarget.value || undefined,
                                    operation: ((model?.mediaConfig as AudioMediaConfig | null)?.operation) ?? 'text-to-speech',
                                  })
                                }}
                              >
                                <option value="">-- 选择配音模型 --</option>
                                {ttsModels.map(m => (
                                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                                ))}
                              </select>
                            </label>
                            <div className="canvas-workflow__param-grid">
                              <label className="canvas-workflow__field">
                                <span>音色 ID 覆写</span>
                                <input
                                  aria-label={`${node.label} 音色 ID`}
                                  placeholder="跟随模型"
                                  value={(node.params?.voiceId as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'voiceId', e.currentTarget.value.trim() || undefined)}
                                />
                              </label>
                              <label className="canvas-workflow__field">
                                <span>输出格式覆写</span>
                                <input
                                  aria-label={`${node.label} 输出格式`}
                                  list={`wf-tts-fmt-${node.id}`}
                                  placeholder="跟随模型（如 mp3_44100_128）"
                                  value={(node.params?.outputFormat as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'outputFormat', e.currentTarget.value.trim() || undefined)}
                                />
                                <datalist id={`wf-tts-fmt-${node.id}`}>
                                  <option value="mp3_44100_128" />
                                  <option value="wav_44100" />
                                  <option value="pcm_44100" />
                                  <option value="opus_48000_64" />
                                </datalist>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>语言代码</span>
                                <input
                                  aria-label={`${node.label} 语言代码`}
                                  placeholder="跟随模型（如 zh）"
                                  value={(node.params?.languageCode as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'languageCode', e.currentTarget.value.trim() || undefined)}
                                />
                              </label>
                              <label className="canvas-workflow__field">
                                <span>语速覆写</span>
                                <input
                                  type="number"
                                  step="0.05"
                                  min={0.1}
                                  max={4}
                                  aria-label={`${node.label} 语速`}
                                  placeholder="跟随模型（0.1-4.0）"
                                  value={node.params?.speed !== undefined ? String(node.params.speed) : ''}
                                  onChange={e => updateNodeParam(node.id, 'speed', e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value))}
                                />
                              </label>
                            </div>
                            <label className="canvas-workflow__field">
                              <span>自定义额外参数（JSON，选填）</span>
                              <textarea
                                aria-label={`${node.label} 自定义额外参数`}
                                rows={2}
                                spellCheck={false}
                                placeholder='例如 {"voice_settings": {"stability": 0.5}}'
                                value={node.id in nodeExtraDrafts ? nodeExtraDrafts[node.id] : formatMediaExtraParams(node.params?.extraParams as Record<string, unknown> | undefined)}
                                onChange={e => updateNodeExtraParamsDraft(node.id, e.currentTarget.value)}
                              />
                              {nodeExtraErrors[node.id] && <span className="canvas-workflow__error">{nodeExtraErrors[node.id]}</span>}
                            </label>
                          </>
                        )}

                        {node.kind === 'transcription' && (
                          <>
                            <label className="canvas-workflow__field">
                              <span>音频转写模型</span>
                              <select
                                aria-label={`${node.label} 转写模型`}
                                value={node.modelRecordId ?? ''}
                                onChange={e => updateNode(node.id, {
                                  modelRecordId: e.currentTarget.value || undefined,
                                  operation: 'audio-transcription',
                                })}
                              >
                                <option value="">-- 选择转写模型 --</option>
                                {transcriptionModels.map(m => (
                                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                                ))}
                              </select>
                            </label>
                            <label className="canvas-workflow__field">
                              <span>或直接绑定已归档音频（留空则读取上游 audio_source 端口）</span>
                              <select
                                aria-label={`${node.label} 音频来源`}
                                value={node.assetId ?? ''}
                                onChange={e => updateNode(node.id, { assetId: e.currentTarget.value || undefined })}
                              >
                                <option value="">使用上游连线音轨</option>
                                {audioAssets.map(a => (
                                  <option key={a.assetId} value={a.assetId}>{a.name}</option>
                                ))}
                              </select>
                            </label>
                            <div className="canvas-workflow__param-grid">
                              <label className="canvas-workflow__field">
                                <span>语言代码</span>
                                <input
                                  aria-label={`${node.label} 语言代码`}
                                  placeholder="跟随模型（如 zh）"
                                  value={(node.params?.languageCode as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'languageCode', e.currentTarget.value.trim() || undefined)}
                                />
                              </label>
                              <label className="canvas-workflow__field">
                                <span>返回格式覆写</span>
                                <input
                                  aria-label={`${node.label} 返回格式`}
                                  list={`wf-stt-fmt-${node.id}`}
                                  placeholder="跟随模型（如 verbose_json）"
                                  value={(node.params?.responseFormat as string | undefined) ?? ''}
                                  onChange={e => updateNodeParam(node.id, 'responseFormat', e.currentTarget.value.trim() || undefined)}
                                />
                                <datalist id={`wf-stt-fmt-${node.id}`}>
                                  <option value="verbose_json" />
                                  <option value="json" />
                                  <option value="text" />
                                  <option value="srt" />
                                  <option value="vtt" />
                                </datalist>
                              </label>
                              <label className="canvas-workflow__field">
                                <span>分段时间戳</span>
                                <select
                                  aria-label={`${node.label} 分段时间戳`}
                                  value={typeof node.params?.timestamps === 'boolean' ? (node.params.timestamps ? 'on' : 'off') : ''}
                                  onChange={e => updateNodeParam(node.id, 'timestamps', e.currentTarget.value === '' ? undefined : e.currentTarget.value === 'on')}
                                >
                                  <option value="">跟随模型</option>
                                  <option value="on">开启</option>
                                  <option value="off">关闭</option>
                                </select>
                              </label>
                            </div>
                            <label className="canvas-workflow__field">
                              <span>自定义额外参数（JSON，选填）</span>
                              <textarea
                                aria-label={`${node.label} 自定义额外参数`}
                                rows={2}
                                spellCheck={false}
                                placeholder='例如 {"temperature": 0}'
                                value={node.id in nodeExtraDrafts ? nodeExtraDrafts[node.id] : formatMediaExtraParams(node.params?.extraParams as Record<string, unknown> | undefined)}
                                onChange={e => updateNodeExtraParamsDraft(node.id, e.currentTarget.value)}
                              />
                              {nodeExtraErrors[node.id] && <span className="canvas-workflow__error">{nodeExtraErrors[node.id]}</span>}
                            </label>
                            {(node.outputText || node.outputSubtitles) && (
                              <div className="canvas-workflow__structured-preview" data-testid={`transcription-output-${node.id}`}>
                                {node.outputText && <div><strong>转写文本：</strong>{node.outputText}</div>}
                                {node.outputSubtitles && <pre>{node.outputSubtitles}</pre>}
                              </div>
                            )}
                          </>
                        )}

                        {node.errorMessage && <div className="canvas-workflow__error">{node.errorMessage}</div>}

                        {boundAsset && node.kind !== 'transcription' && (
                          <MediaAssetPlayer sessionId={sessionId} asset={boundAsset} compact />
                        )}

                        {canRunNode && (
                          <div className="canvas-workflow__row">
                            <button
                              type="button"
                              className="btn btn--sm btn--primary"
                              disabled={running || !!busyNodeId}
                              onClick={() => void runNode(node.id, false)}
                              data-testid={`run-node-${node.id}`}
                            >
                              {running ? <Spinner size={12} /> : null}
                              {node.kind === 'film'
                                ? '执行依赖并导出成片'
                                : node.kind === 'storyboard'
                                  ? '生成结构化分镜'
                                  : node.kind === 'transcription'
                                    ? '执行转写'
                                    : node.stale
                                      ? '重新生成（已过期）'
                                      : '运行节点'}
                            </button>
                            {(node.assetId || node.outputText || node.structuredOutput) && node.kind !== 'film' && (
                              <button
                                type="button"
                                className="btn btn--sm"
                                disabled={running || !!busyNodeId}
                                onClick={() => void runNode(node.id, true)}
                              >
                                强制重生成
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>

                <h3 className="canvas-workflow__section-title">
                  <span>执行连线（有类型端口 · 拒绝环与错型）</span>
                  <span>共 {edges.length} 条</span>
                </h3>

                <div className="canvas-workflow__edge-builder">
                  <label className="canvas-workflow__field">
                    <span>上游节点</span>
                    <select value={fromNodeId} onChange={e => { setFromNodeId(e.currentTarget.value); setFromPort('') }} data-testid="edge-from-node">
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
                    <select value={toNodeId} onChange={e => { setToNodeId(e.currentTarget.value); setToPort('') }} data-testid="edge-to-node">
                      <option value="">选择下游节点</option>
                      {nodes.filter(n => MEDIA_NODE_PORTS[n.kind].some(p => p.direction === 'in')).map(n => (
                        <option key={n.id} value={n.id}>{n.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="canvas-workflow__field">
                    <span>输入端口</span>
                    <select value={toPort} onChange={e => setToPort(e.currentTarget.value)} disabled={!selectedToNode} data-testid="edge-to-port">
                      <option value="">选择输入端口</option>
                      {toInPorts.map(p => (
                        <option key={p.name} value={p.name}>{p.label} ({p.dataType})</option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    disabled={!fromNodeId || !fromPort || !toNodeId || !toPort || mutationBusy}
                    onClick={() => void addEdge()}
                    data-testid="add-media-edge"
                  >
                    添加连线
                  </button>
                </div>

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
              </>
            )}

            {tab === 'timeline' && (
              <>
                <div className="canvas-workflow__toolbar">
                  <label className="canvas-workflow__row">
                    <span>宽度</span>
                    <input type="number" min={160} max={1920} step={2} value={timeline.width} onChange={e => updateTimeline(t => ({ ...t, width: Number(e.currentTarget.value) || 1280 }))} />
                  </label>
                  <label className="canvas-workflow__row">
                    <span>高度</span>
                    <input type="number" min={160} max={1080} step={2} value={timeline.height} onChange={e => updateTimeline(t => ({ ...t, height: Number(e.currentTarget.value) || 720 }))} />
                  </label>
                  <label className="canvas-workflow__row">
                    <span>帧率</span>
                    <input type="number" min={1} max={60} value={timeline.fps} onChange={e => updateTimeline(t => ({ ...t, fps: Number(e.currentTarget.value) || 30 }))} />
                  </label>
                  <label className="canvas-workflow__row">
                    <span>文件名</span>
                    <input
                      type="text"
                      aria-label="导出文件名"
                      value={timeline.outputName ?? 'short-film.mp4'}
                      onChange={e => updateTimeline(t => ({ ...t, outputName: e.currentTarget.value }))}
                    />
                  </label>
                  <label className="canvas-workflow__row">
                    <input type="checkbox" checked={timeline.includeClipAudio} onChange={e => updateTimeline(t => ({ ...t, includeClipAudio: e.currentTarget.checked }))} />
                    <span>混入生成视频原声（默认关闭）</span>
                  </label>
                  <button type="button" className="btn btn--sm" disabled={mutationBusy} onClick={() => void commitCurrentGraph()}>保存时间线</button>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    disabled={mutationBusy || !timeline.clips.length || (ffmpeg !== null && !ffmpeg.available)}
                    onClick={() => void runExport()}
                    data-testid="export-timeline-mp4"
                  >
                    {exporting ? <Spinner size={12} /> : null}
                    导出 MP4 成片
                  </button>
                </div>

                <h3 className="canvas-workflow__section-title">
                  <span>视频镜头轨道（镜头顺序严格由本轨道槽位决定，支持拖拽或按钮排序）</span>
                  <button type="button" className="btn btn--sm" onClick={() => void addClipSlot()}>+ 添加镜头槽位</button>
                </h3>

                <div className="canvas-workflow__timeline-list" data-testid="timeline-clips-list">
                  {timeline.clips.map((clip, idx) => (
                    <div
                      key={clip.slotId}
                      draggable
                      onDragStart={() => setDragClipIdx(idx)}
                      onDragOver={e => {
                        e.preventDefault()
                        if (dragOverClipIdx !== idx) setDragOverClipIdx(idx)
                      }}
                      onDragLeave={() => { if (dragOverClipIdx === idx) setDragOverClipIdx(null) }}
                      onDrop={e => {
                        e.preventDefault()
                        const from = dragClipIdx
                        setDragClipIdx(null)
                        setDragOverClipIdx(null)
                        if (from !== null && from !== idx) void reorderClip(from, idx)
                      }}
                      onDragEnd={() => { setDragClipIdx(null); setDragOverClipIdx(null) }}
                      className={`canvas-workflow__timeline-item${dragOverClipIdx === idx ? ' is-drag-over' : ''}`}
                      data-timeline-slot-id={clip.slotId}
                    >
                      <span className="canvas-workflow__drag-handle" title="拖拽调整镜头顺序" aria-hidden="true">⋮⋮</span>
                      <strong>#{idx + 1}</strong>
                      <select
                        aria-label={`槽位 ${idx + 1} 视频来源`}
                        value={clip.nodeId ? `node:${clip.nodeId}` : clip.assetId ? `asset:${clip.assetId}` : ''}
                        onChange={e => {
                          const val = e.currentTarget.value
                          updateTimeline(t => ({
                            ...t,
                            clips: t.clips.map(c => c.slotId !== clip.slotId ? c : val.startsWith('node:')
                              ? { ...c, nodeId: val.slice(5), assetId: nodes.find(n => n.id === val.slice(5))?.assetId ?? '' }
                              : val.startsWith('asset:') ? { ...c, nodeId: undefined, assetId: val.slice(6) } : { ...c, nodeId: undefined, assetId: '' }),
                          }))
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
                      <label>
                        入点(ms)
                        <input
                          type="number"
                          min={0}
                          step={100}
                          value={clip.trimStartMs ?? 0}
                          onChange={e => updateTimeline(t => ({
                            ...t,
                            clips: t.clips.map(c => c.slotId === clip.slotId ? { ...c, trimStartMs: Math.max(0, Number(e.currentTarget.value) || 0) } : c),
                          }))}
                        />
                      </label>
                      <label>
                        出点(ms)
                        <input
                          type="number"
                          min={0}
                          step={100}
                          placeholder="全长"
                          value={clip.trimEndMs ?? ''}
                          onChange={e => {
                            const raw = e.currentTarget.value.trim()
                            updateTimeline(t => ({
                              ...t,
                              clips: t.clips.map(c => c.slotId === clip.slotId ? { ...c, trimEndMs: raw ? Math.max(0, Number(raw) || 0) : undefined } : c),
                            }))
                          }}
                        />
                      </label>
                      <button type="button" className="btn btn--sm" disabled={idx === 0} onClick={() => void moveClip(idx, -1)} aria-label={`上移镜头 ${idx + 1}`}>↑</button>
                      <button type="button" className="btn btn--sm" disabled={idx === timeline.clips.length - 1} onClick={() => void moveClip(idx, 1)} aria-label={`下移镜头 ${idx + 1}`}>↓</button>
                      <button type="button" className="btn btn--sm" onClick={() => void removeClip(clip.slotId)}>移除</button>
                    </div>
                  ))}
                  {!timeline.clips.length && <p className="media-asset-player__status">尚未添加镜头槽位。添加视频节点或手动新增槽位后即可排序与裁剪。</p>}
                </div>

                <h3 className="canvas-workflow__section-title">
                  <span>音轨轨道（旁白与导入背景音 · 支持偏移、裁剪与音量混音）</span>
                  <button type="button" className="btn btn--sm" onClick={() => bgmInputRef.current?.click()} data-testid="import-bgm-button">+ 导入背景音</button>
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
                          updateTimeline(t => ({
                            ...t,
                            audioTracks: t.audioTracks.map((tr: TimelineAudioTrack) => tr.trackId !== track.trackId ? tr : val.startsWith('node:')
                              ? { ...tr, nodeId: val.slice(5), assetId: nodes.find(n => n.id === val.slice(5))?.assetId ?? '' }
                              : val.startsWith('asset:') ? { ...tr, nodeId: undefined, assetId: val.slice(6) } : { ...tr, nodeId: undefined, assetId: '' }),
                          }))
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
                      <label>
                        偏移(ms)
                        <input
                          type="number"
                          min={0}
                          step={100}
                          value={track.offsetMs ?? 0}
                          onChange={e => updateTimeline(t => ({
                            ...t,
                            audioTracks: t.audioTracks.map(tr => tr.trackId === track.trackId ? { ...tr, offsetMs: Math.max(0, Number(e.currentTarget.value) || 0) } : tr),
                          }))}
                        />
                      </label>
                      <label>
                        入点(ms)
                        <input
                          type="number"
                          min={0}
                          step={100}
                          value={track.trimStartMs ?? 0}
                          onChange={e => updateTimeline(t => ({
                            ...t,
                            audioTracks: t.audioTracks.map(tr => tr.trackId === track.trackId ? { ...tr, trimStartMs: Math.max(0, Number(e.currentTarget.value) || 0) } : tr),
                          }))}
                        />
                      </label>
                      <label>
                        出点(ms)
                        <input
                          type="number"
                          min={0}
                          step={100}
                          placeholder="全长"
                          value={track.trimEndMs ?? ''}
                          onChange={e => {
                            const raw = e.currentTarget.value.trim()
                            updateTimeline(t => ({
                              ...t,
                              audioTracks: t.audioTracks.map(tr => tr.trackId === track.trackId ? { ...tr, trimEndMs: raw ? Math.max(0, Number(raw) || 0) : undefined } : tr),
                            }))
                          }}
                        />
                      </label>
                      <label>
                        音量
                        <input
                          type="number"
                          min={0}
                          max={2}
                          step={0.1}
                          value={track.volume ?? 1}
                          onChange={e => updateTimeline(t => ({
                            ...t,
                            audioTracks: t.audioTracks.map(tr => tr.trackId === track.trackId ? { ...tr, volume: Math.min(2, Math.max(0, Number(e.currentTarget.value) || 0)) } : tr),
                          }))}
                        />
                      </label>
                      <button type="button" className="btn btn--sm" onClick={() => void removeAudioTrack(track.trackId)}>移除</button>
                    </div>
                  ))}
                  {!timeline.audioTracks.length && <p className="media-asset-player__status">暂无音轨。可添加旁白节点或导入本地背景音乐。</p>}
                </div>
              </>
            )}

            {tab === 'exports' && (
              <>
                <h3 className="canvas-workflow__section-title">
                  <span>已导出成片（支持流式拖播与 SHA-256 校验另存，重开仍可播放）</span>
                  <span>共 {exportAssets.length} 部</span>
                </h3>
                {exportAssets.length === 0 ? (
                  <p className="media-asset-player__status">尚未导出成片。在「时间线」配置镜头并点击「导出 MP4 成片」后将显示在这里。</p>
                ) : (
                  exportAssets.map(asset => (
                    <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} />
                  ))
                )}

                {assets.filter(a => a.role !== 'export').length > 0 && (
                  <>
                    <h3 className="canvas-workflow__section-title">
                      <span>本会话其它已归档媒体资产</span>
                      <span>共 {assets.filter(a => a.role !== 'export').length} 项</span>
                    </h3>
                    {assets.filter(a => a.role !== 'export').map(asset => (
                      <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} compact />
                    ))}
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  )
}
