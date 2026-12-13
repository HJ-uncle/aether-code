import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { isImageReferenceMime } from '@shared/model-kind'
import { requireImageFeature } from '@renderer/core/engine/model-settings-request'
import { getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { useModels } from '@renderer/core/engine/model-store'
import { useApp } from '@renderer/core/app-context'
import { canDelegateImages, resolveImageDelegate } from '@renderer/core/engine/image-delegate'
import { prewarmFinalResultThumbnail, readFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { Select } from '@renderer/ui/Select'
import type { SessionController } from '../sessions/session-presentation'
import { getSessionState } from '../sessions/state'
import { openAppSettings } from '../settings/app-settings-navigation'
import type { RootRun } from '@shared/root-run'
import { canvasMediaSyncMeta, canvasMediaTools, legacyImagePrompt } from './legacy-image-prompts'
import { type CanvasBoard, type CanvasContentSummary, type CanvasNode, CanvasPublicationHistory, sessionCanvasBoard, summarizeCanvasNodes } from './canvas-board'
import { referenceThumbnailsToPrewarm } from './canvas-reference-warmup'
import { listMediaAssets, listMediaJobs, type MediaAssetRecord, type MediaJobRecord } from '@renderer/core/engine/media'


const finalResultFingerprints = new WeakMap<FinalResult, string>()

function finalResultFingerprint(result: FinalResult): string {
  const cached = finalResultFingerprints.get(result)
  if (cached !== undefined) return cached
  const items = result.items
    .map(item => `${item.id}\u001d${item.assetId}\u001d${item.sha256}\u001d${item.toolCallId ?? ''}\u001d${item.imageFrame?.index ?? ''}\u001d${item.sourceImage?.runId ?? ''}:${item.sourceImage?.assetId ?? ''}`)
    .join('\u001c')
  const inputs = result.imageInputs?.length
    ? result.imageInputs
      .map(input => `${input.assetId}\u001d${input.sha256}\u001d${input.sourceImage?.runId ?? ''}:${input.sourceImage?.assetId ?? ''}`)
      .join('\u001c')
    : ''
  const fingerprint = `${result.runId}\u001f${result.turnId}\u001f${result.assistantMessageId}\u001f${result.presentation ?? ''}\u001f${result.publishedAt}\u001f${items}\u001f${inputs}`
  finalResultFingerprints.set(result, fingerprint)
  return fingerprint
}

interface CanvasActions {
  board: CanvasBoard
  ready: boolean
  sessionId: string
  pin: (result: FinalResult, item: FinalResultItem, size?: { width: number; height: number }) => void
  revealMedia: (result: FinalResult, item: FinalResultItem) => void
  publications: () => Iterable<FinalResult>,
  version: number
  positions: Map<string, number>
  prepare: (text: string) => void
  attach: (result: FinalResult, role?: 'base') => Promise<void>
  imageEditBaseStatus: 'checking' | 'supported' | 'unavailable'
}
const CanvasContext = createContext<CanvasActions | null>(null)
export const useSessionCanvas = (): CanvasActions | null => useContext(CanvasContext)
const EMPTY_CANVAS_NODES: readonly CanvasNode[] = []
const EMPTY_CANVAS_SUMMARY: CanvasContentSummary = { total: 0, generating: 0, images: 0, videos: 0, audios: 0, notes: 0, label: '' }
const subscribeEmptyCanvas = (): (() => void) => () => {}

export function useSessionCanvasSummary(): CanvasContentSummary {
  const canvas = useSessionCanvas()
  const board = canvas?.board ?? null
  const subscribe = useCallback((listener: () => void) => board ? board.subscribe(listener) : subscribeEmptyCanvas(), [board])
  const getNodes = useCallback(() => board ? board.snapshot().nodes : EMPTY_CANVAS_NODES, [board])
  const nodes = useSyncExternalStore(subscribe, getNodes)
  return useMemo(() => nodes.length ? summarizeCanvasNodes(nodes) : EMPTY_CANVAS_SUMMARY, [nodes])
}

export function CanvasSessionProvider({ controller, onOpen, onDraftReady, children }: {
  controller: SessionController; onOpen: () => void; onDraftReady: () => void; children: ReactNode
}): JSX.Element {
  const { settings } = useApp()
  const source = getEngineSource(), storage = getEngineStorageKey(), sessionId = controller.activeTask?.id
  const board = useMemo(() => sessionId && controller.ready ? sessionCanvasBoard(localStorage, storage, sessionId, window.aether.canvasBoard) : null,
    [storage, sessionId, source, controller.ready])
  const subscribeBoard = useCallback((listener: () => void) => board ? board.subscribe(listener) : () => {}, [board])
  const boardReady = useSyncExternalStore(subscribeBoard, () => board?.ready ?? false)
  const current = useCallback(() => source === getEngineSource() && storage === getEngineStorageKey() && sessionId === getSessionState(storage).activeTaskId, [source, storage, sessionId])
  const [baseCapability, setBaseCapability] = useState<{ source: number; supported: boolean }>()
  const imageEditBaseStatus = baseCapability?.source !== source ? 'checking' : baseCapability.supported ? 'supported' : 'unavailable'
  useEffect(() => {
    if (!board) return
    let current = true
    const publish = (supported: boolean): void => {
      if (current && source === getEngineSource()) setBaseCapability({ source, supported })
    }
    void requireImageFeature('imageEditBase', source).then(() => publish(true), () => publish(false))
    return () => { current = false }
  }, [board, source])
  const publicationHistory = useMemo(() => board && sessionId ? new CanvasPublicationHistory(sessionId) : null, [board, sessionId, source])
  const positions = useMemo(() => new Map<string, number>(), [board, source])
  const seenPlans = useMemo(() => new Map<string, string>(), [board])
  const seenLegacyMessages = useMemo(() => new WeakSet<object>(), [board])
  const messagesRef = useRef(controller.messages)
  messagesRef.current = controller.messages
  const restoringPublications = useRef<{ board: CanvasBoard; sessionId: string } | null>(null)
  const [publicationRecovery, retryPublicationRecovery] = useState(0)
  const displayTurns = controller.displayTurns
  const displayLoadedTurnIds = controller.displayLoadedTurnIds
  const displayHistoryLoading = controller.displayHistoryLoading
  const displayHistoryError = controller.displayHistoryError
  const loadDisplayTurn = controller.loadDisplayTurn
  const missingPublications = Boolean(displayTurns?.some(turn => !displayLoadedTurnIds.includes(turn.userMessageId)))

  useEffect(() => {
    if (!board || !boardReady || !sessionId || !controller.historyReady || !current() ||
      !missingPublications || displayHistoryLoading || displayHistoryError || restoringPublications.current) return
    const restoration = { board, sessionId }
    restoringPublications.current = restoration
    // Canvas needs the complete publication catalog, not only the visible tail.
    // Each page is published as it arrives; conversation DOM remains windowed.
    void loadDisplayTurn(undefined, true, true).then(() => {
      if (restoringPublications.current !== restoration) return
      restoringPublications.current = null
      // A foreground navigation can supersede this idle read. Resume from the
      // pages already cached rather than restarting or losing older publications.
      retryPublicationRecovery(value => value + 1)
    })
    return () => {
      if (restoringPublications.current === restoration) restoringPublications.current = null
    }
  }, [board, boardReady, sessionId, controller.historyReady, current, missingPublications,
    displayHistoryLoading, displayHistoryError, loadDisplayTurn, publicationRecovery])

  const syncDigest = useMemo(() => {
    if (!board || !boardReady || !sessionId || !controller.historyReady) {
      return {
        videoReferenceKey: '',
        mediaToolsKey: '',
        hasMediaTools: false,
        imageBatchKey: '',
        publicationKey: '',
        legacyPromptKey: ''
      }
    }
    const messages = controller.messages
    const media = canvasMediaSyncMeta(messages, sessionId)
    let batchParts: string[] | null = null
    const publicationParts: string[] = []
    let legacyParts: string[] | null = null
    const batchVersions = new Map<string, { version: number; terminal: boolean }>()
    for (const message of messages) {
      const run = message.run
      if (run?.sessionId === sessionId) {
        publicationParts.push(`${message.id}:run:${run.runId}:${run.turnId}:${run.seq}`)
      }
      if (run?.imageBatch && run.sessionId === sessionId) {
        const terminal = run.status !== 'running' && run.status !== 'waiting'
        const prev = batchVersions.get(run.runId)
        if (!prev || run.version > prev.version || (run.version === prev.version && terminal !== prev.terminal)) {
          batchVersions.set(run.runId, { version: run.version, terminal })
        }
      }
      const r = message.finalResult
      if (r && r.sessionId === sessionId) {
        publicationParts.push(`${message.id}\u001f${finalResultFingerprint(r)}`)
        if (r.presentation === 'generated-image' && message.tools.length) {
          if (!legacyParts) legacyParts = []
          legacyParts.push(`${message.id}\u001f${r.runId}\u001f${message.tools.length}`)
        }
      } else {
        publicationParts.push(message.id)
      }
    }
    if (batchVersions.size) {
      batchParts = []
      for (const [runId, info] of batchVersions) {
        batchParts.push(`${runId}\u001f${info.version}\u001f${info.terminal ? '1' : '0'}`)
      }
    }
    return {
      videoReferenceKey: media.videoReferenceKey,
      mediaToolsKey: media.mediaToolsKey,
      hasMediaTools: media.hasMediaTools,
      imageBatchKey: batchParts ? batchParts.join('\u001e') : '',
      publicationKey: publicationParts.join('\u001e'),
      legacyPromptKey: legacyParts ? legacyParts.join('\u001e') : ''
    }
  }, [board, boardReady, sessionId, controller.historyReady, controller.messages])

  const [referencesState, setReferencesState] = useState<{ board: CanvasBoard; key: string } | null>(null)
  const lastClearedBoardRef = useRef<CanvasBoard | null>(null)
  const referencesReady = Boolean(
    board && boardReady && (
      !syncDigest.videoReferenceKey ||
      (referencesState?.board === board && referencesState.key === syncDigest.videoReferenceKey)
    )
  )

  useEffect(() => {
    if (!board || !sessionId || !controller.historyReady || !current()) return
    if (!syncDigest.videoReferenceKey) {
      if (lastClearedBoardRef.current !== board) {
        board.syncMediaReferences([], [], [])
        lastClearedBoardRef.current = board
      }
      return
    }
    lastClearedBoardRef.current = null
    let active = true
    const videoKey = syncDigest.videoReferenceKey
    const jobs = listMediaJobs(sessionId).catch((error: unknown): MediaJobRecord[] => { console.warn('画布未能读取媒体作业，使用同轮落位。', error); return [] })
    const assets = listMediaAssets(sessionId).catch((error: unknown): MediaAssetRecord[] => { console.warn('画布未能读取媒体资产，使用同轮落位。', error); return [] })
    void Promise.all([jobs, assets]).then(([jobRecords, assetRecords]) => {
      if (!active || !current()) return
      board.syncMediaReferences(canvasMediaTools(messagesRef.current, sessionId), jobRecords, assetRecords)
      setReferencesState({ board, key: videoKey })
    })
    return () => { active = false }
  }, [board, sessionId, controller.historyReady, syncDigest.videoReferenceKey, current])

  const lastMediaToolsKeyRef = useRef<{ board: CanvasBoard; key: string } | null>(null)
  const lastPublicationBoardRef = useRef<{ board: CanvasBoard; key: string } | null>(null)

  useLayoutEffect(() => {
    if (!board || !referencesReady || !publicationHistory || !controller.historyReady || !current() || !sessionId) return
    const messages = messagesRef.current
    const mediaToolsChanged = lastMediaToolsKeyRef.current?.board !== board || lastMediaToolsKeyRef.current.key !== syncDigest.mediaToolsKey
    const publicationChanged = lastPublicationBoardRef.current?.board !== board || lastPublicationBoardRef.current.key !== syncDigest.publicationKey
    let resolvedMediaTools: ReturnType<typeof canvasMediaTools> | undefined
    if (mediaToolsChanged) {
      lastMediaToolsKeyRef.current = { board, key: syncDigest.mediaToolsKey }
      resolvedMediaTools = syncDigest.hasMediaTools ? canvasMediaTools(messages, sessionId) : []
      board.syncMediaTools(resolvedMediaTools)
    }
    if (publicationChanged) {
      lastPublicationBoardRef.current = { board, key: syncDigest.publicationKey }
      if (publicationHistory.observe(messages)) {
        board.syncPublications(publicationHistory)
        // Re-sync running/terminal media frames after publication pruning so frames previously masked by stale published nodes materialize immediately.
        if (syncDigest.hasMediaTools) {
          board.syncMediaTools(resolvedMediaTools ?? canvasMediaTools(messages, sessionId))
        }
      }
    }
    if (syncDigest.imageBatchKey) {
      const runs = new Map<string, RootRun>()
      for (const message of messages) {
        const run = message.run
        if (!run?.imageBatch || run.sessionId !== sessionId || (runs.get(run.runId)?.version ?? -1) >= run.version) continue
        runs.set(run.runId, run)
      }
      for (const run of runs.values()) if (run.imageBatch) {
        const terminal = run.status !== 'running' && run.status !== 'waiting'
        const planKey = `${run.version}:${terminal ? '1' : '0'}`
        if (seenPlans.get(run.runId) !== planKey) {
          board.syncFrames(run.runId, run.imageBatch, terminal, run.turnId)
          seenPlans.set(run.runId, planKey)
        }
      }
    }
    if (syncDigest.legacyPromptKey) {
      for (const message of messages) {
        if (seenLegacyMessages.has(message)) continue
        const r = message.finalResult
        if (r?.sessionId !== sessionId || r?.presentation !== 'generated-image' || !message.tools.length) continue
        seenLegacyMessages.add(message)
        for (const item of r.items) if (item.kind === 'image' && !item.imageFrame) {
          const prompt = legacyImagePrompt(message, item)
          if (prompt) board.rememberPrompt(r, item, prompt)
        }
      }
    }
  }, [
    board,
    publicationHistory,
    seenPlans,
    seenLegacyMessages,
    sessionId,
    current,
    referencesReady,
    controller.historyReady,
    syncDigest.mediaToolsKey,
    syncDigest.hasMediaTools,
    syncDigest.publicationKey,
    syncDigest.imageBatchKey,
    syncDigest.legacyPromptKey
  ])

  useEffect(() => {
    if (!board || !sessionId || !referencesReady || !controller.historyReady || !current()) return
    const controllerForWarmup = new AbortController()
    let idle: number | undefined, fallback: number | undefined
    const delay = window.setTimeout(() => {
      const warm = (): void => {
        if (!current()) return
        // Every locator is still authorized independently by loadThumbnail.
        for (const node of referenceThumbnailsToPrewarm(board.snapshot().nodes)) {
          void prewarmFinalResultThumbnail(node.result, node.result.items[0], controllerForWarmup.signal, source)
            .catch(error => { if (!controllerForWarmup.signal.aborted) console.debug('画布参考快照预热未完成。', error) })
        }
      }
      const browserWindow = window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number }
      idle = browserWindow.requestIdleCallback?.(warm, { timeout: 1500 })
      if (idle === undefined) fallback = window.setTimeout(warm, 0)
    }, 500)
    return () => {
      window.clearTimeout(delay)
      window.clearTimeout(fallback)
      if (idle !== undefined) {
        const browserWindow = window as Window & { cancelIdleCallback?: (id: number) => void }
        browserWindow.cancelIdleCallback?.(idle)
      }
      controllerForWarmup.abort()
    }
  }, [board, sessionId, source, referencesReady, controller.historyReady, syncDigest.publicationKey, current])

  const { loaded, loading, error: catalogError, refresh } = useModels()
  const choices = useMemo(() => controller.models.filter(canDelegateImages), [controller.models])
  // A text model and an image gateway can share the same upstream slug. Only a saved connection ID is an image choice.
  const selected = useMemo(() => choices.find(m => m.id === (controller.pickerModelId || controller.defaultModelId)), [choices, controller.pickerModelId, controller.defaultModelId])
  const delegate = useMemo(() => resolveImageDelegate(settings, storage, controller.models), [settings, storage, controller.models])
  const [prompt, setPrompt] = useState<{ board: CanvasBoard; source: number; text: string; modelId: string } | null>(null)
  const pending = prompt?.board === board && prompt?.source === source ? prompt : null
  if (prompt && !pending) setPrompt(null)
  const attachingRef = useRef<Set<string>>(new Set())
  const prepareDraft = controller.prepareCanvasImageDraft
  const apply = useCallback((text: string, modelId: string): void => {
    if (!current()) return
    try {
      prepareDraft(text, modelId)
      setPrompt(null); onDraftReady()
      toast.info('描述已放入对话输入框，确认后即可生成。')
    } catch (error) { toast.info(error instanceof Error ? error.message : '无法准备出图，请稍后重试。') }
  }, [current, prepareDraft, onDraftReady])
  const actions = useMemo<CanvasActions | null>(() => board && sessionId ? { board, ready: boardReady, sessionId,
    publications: () => publicationHistory?.values() ?? [], version: publicationRecovery, positions,
    pin(result, item, size) {
      if (!current() || result.sessionId !== sessionId) return
      try { board.addImage(result, item, size, publicationHistory?.values()); onOpen() } catch (error) { toast.info(error instanceof Error ? error.message : '无法在画布中查看这张图。') }
    },
    revealMedia(result, item) {
      if (!current() || result.sessionId !== sessionId) return
      try { board.revealMedia(result, item); onOpen() } catch (error) { toast.info(error instanceof Error ? error.message : '无法在画布中查看这份媒体。') }
    },
    imageEditBaseStatus,
    async attach(result, role) {
      const item = result.items[0]
      if (!current() || result.sessionId !== sessionId || !item || item.kind !== 'image') return
      const attachKey = `${sessionId}:${role}:${result.runId}:${item.assetId}`
      if (attachingRef.current.has(attachKey)) return
      attachingRef.current.add(attachKey)
      const locator = { runId: result.runId, assetId: item.assetId }
      const load = async (): Promise<File> => {
        const asset = await readFinalResultAsset(result, item, source)
        if (!current()) throw new Error('会话已切换，原图未加入草稿。')
        return new File([asset.bytes], item.name, { type: asset.mimeType })
      }
      try {
        if (role === 'base') {
          if (imageEditBaseStatus !== 'supported' || !isImageReferenceMime(item.mimeType)) return
          if (!await controller.setCanvasImageEditBase(load, locator)) return
        } else await controller.addImage(await load(), undefined, locator)
        if (current()) { onDraftReady(); toast.info(role === 'base' ? '原图已设为本轮底图，尚未发送。' : '原图已加入当前会话的输入框。') }
      } catch (error) { if (current()) toast.warning(error instanceof Error ? error.message : '未能把原图加入会话，请重试。') }
      finally { attachingRef.current.delete(attachKey) }
    },
    prepare(input) {
      const text = input.trim()
      if (!text || !current()) return
      const model = selected ?? delegate
      if (model) apply(text, model.id)
      else {
        setPrompt({ board, source, text, modelId: '' })
        if (!choices.length && !loaded && !loading) void refresh()
      }
    }
  } : null, [board, boardReady, sessionId, current, onOpen, selected, delegate, choices, apply, loaded, loading, refresh, source,
    controller.addImage, controller.setCanvasImageEditBase, onDraftReady, publicationHistory, imageEditBaseStatus, publicationRecovery, positions])
  return <CanvasContext.Provider value={actions}>{children}
    {pending ? <Dialog title="选择出图模型" width={380} onClose={() => setPrompt(null)}
      footer={choices.length ? <button type="button" className="btn btn--primary" disabled={!choices.some(m => m.id === pending.modelId)} onClick={() => apply(pending.text, pending.modelId)}>放入输入框</button>
        : loading || !loaded || catalogError ? <button type="button" className="btn" disabled={loading} onClick={() => void refresh()}>重新读取模型</button>
        : <button type="button" className="btn btn--primary" onClick={() => { setPrompt(null); openAppSettings('models') }}>打开模型设置</button>}>
      {choices.length ? <Select ariaLabel="画布出图模型" value={pending.modelId} triggerLabel={pending.modelId ? undefined : '选择图像模型'}
        options={choices.map(m => ({ value: m.id, label: m.displayName?.trim() || m.modelId, description: `${m.provider.replace(/^gateway:/, '')} · ${m.modelId}` }))}
        onChange={modelId => setPrompt({ ...pending, modelId })} /> : <p role="status">{loading || !loaded ? '正在读取模型列表…' : catalogError ? '暂时无法读取模型列表，便签已保留。' : '还没有可用的图像模型。请在模型设置里添加或启用一个，便签会保留在这里。'}</p>}
    </Dialog> : null}
  </CanvasContext.Provider>
}
