import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type JSX, type ReactNode } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { useModels } from '@renderer/core/engine/model-store'
import { useApp } from '@renderer/core/app-context'
import { canDelegateImages, resolveImageDelegate } from '@renderer/core/engine/image-delegate'
import { readFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { Select } from '@renderer/ui/Select'
import type { SessionController } from '../sessions/session-presentation'
import { getSessionState } from '../sessions/state'
import { openAppSettings } from '../settings/app-settings-navigation'
import type { RootRun } from '@shared/root-run'
import { legacyImagePrompt } from './legacy-image-prompts'
import { type CanvasBoard, CanvasImageHistory, sessionCanvasBoard } from './canvas-board'

interface CanvasActions {
  board: CanvasBoard
  sessionId: string
  pin: (result: FinalResult, item: FinalResultItem, size?: { width: number; height: number }) => void
  prepare: (text: string) => void
  attach: (result: FinalResult) => Promise<void>
}
const CanvasContext = createContext<CanvasActions | null>(null)
export const useSessionCanvas = (): CanvasActions | null => useContext(CanvasContext)

export function CanvasSessionProvider({ controller, onOpen, onDraftReady, children }: {
  controller: SessionController; onOpen: () => void; onDraftReady: () => void; children: ReactNode
}): JSX.Element {
  const { settings } = useApp()
  const source = getEngineSource(), storage = getEngineStorageKey(), sessionId = controller.activeTask?.id
  const board = useMemo(() => sessionId && controller.ready ? sessionCanvasBoard(localStorage, storage, sessionId) : null,
    [storage, sessionId, source, controller.ready])
  const current = useCallback(() => source === getEngineSource() && storage === getEngineStorageKey() && sessionId === getSessionState(storage).activeTaskId, [source, storage, sessionId])
  const imageHistory = useMemo(() => board && sessionId ? new CanvasImageHistory(sessionId) : null, [board, sessionId, source])
  const seenPlans = useMemo(() => new Map<string, number>(), [board])
  useLayoutEffect(() => {
    if (!board || !imageHistory || !controller.historyReady || !current()) return
    const runs = new Map<string, RootRun>()
    for (const message of controller.messages) {
      const run = message.run
      if (!run?.imageBatch || run.sessionId !== sessionId || (runs.get(run.runId)?.version ?? -1) >= run.version) continue
      runs.set(run.runId,run)
    }
    if (imageHistory.observe(controller.messages)) board.syncImages(imageHistory)
    for (const run of runs.values()) if (run.imageBatch && seenPlans.get(run.runId) !== run.version) {
      board.syncFrames(run.runId, run.imageBatch, run.status !== 'running' && run.status !== 'waiting'); seenPlans.set(run.runId, run.version)
    }
    for (const message of controller.messages) {
      const r = message.finalResult
      if (r?.sessionId !== sessionId || r?.presentation !== 'generated-image' || !message.tools.length) continue
      for (const item of r.items) if (item.kind === 'image' && !item.imageFrame) {
        const prompt = legacyImagePrompt(message, item)
        if (prompt) board.rememberPrompt(r, item, prompt)
      }
    }
  }, [board, imageHistory, seenPlans, sessionId, current, controller.historyReady, controller.messages])
  const { loaded, loading, error: catalogError, refresh } = useModels()
  const choices = useMemo(() => controller.models.filter(canDelegateImages), [controller.models])
  // A text model and an image gateway can share the same upstream slug. Only a saved connection ID is an image choice.
  const selected = choices.find(m => m.id === (controller.pickerModelId || controller.defaultModelId))
  const delegate = resolveImageDelegate(settings, storage, controller.models)
  const [prompt, setPrompt] = useState<{ board: CanvasBoard; source: number; text: string; modelId: string } | null>(null)
  const pending = prompt?.board === board && prompt?.source === source ? prompt : null
  if (prompt && !pending) setPrompt(null)
  const prepareDraft = controller.prepareCanvasImageDraft
  const apply = useCallback((text: string, modelId: string): void => {
    if (!current()) return
    try {
      prepareDraft(text, modelId)
      setPrompt(null); onDraftReady()
      toast.info('描述已放入对话输入框，确认后即可生成。')
    } catch (error) { toast.info(error instanceof Error ? error.message : '无法准备出图，请稍后重试。') }
  }, [current, prepareDraft, onDraftReady])
  const actions = useMemo<CanvasActions | null>(() => board && sessionId ? { board, sessionId,
    pin(result, item, size) {
      if (!current() || result.sessionId !== sessionId) return
      try { board.addImage(result, item, size, imageHistory?.values()); onOpen() } catch (error) { toast.info(error instanceof Error ? error.message : '无法在画布中查看这张图。') }
    },
    async attach(result) {
      const item = result.items[0]
      if (!current() || result.sessionId !== sessionId || !item || item.kind !== 'image') return
      try {
        const asset = await readFinalResultAsset(result, item, source)
        if (!current()) return
        // Send the verified original bytes to the existing file attachment flow, never a canvas thumbnail or a local path.
        await controller.addImage(new File([asset.bytes], item.name, { type: asset.mimeType }), undefined, { runId: result.runId, assetId: item.assetId })
        if (current()) { onDraftReady(); toast.info('原图已加入当前会话的输入框。') }
      } catch (error) { if (current()) toast.warning(error instanceof Error ? error.message : '未能把原图加入会话，请重试。') }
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
  } : null, [board, sessionId, current, onOpen, selected, delegate, choices, apply, loaded, loading, refresh, source, controller.addImage, onDraftReady, imageHistory])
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
