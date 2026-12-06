import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent } from 'react'
import { isGeneratedImageOutput, type FinalResult } from '@shared/final-result'
import { isImageReferenceMime } from '@shared/model-kind'
import { formatSize } from '@renderer/core/editor/preview'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { formatElapsedDuration, formatTimestamp } from '../conversation/shared/usage'
import { imageToolTiming, imageTurnDetails, imageUsedModel, type CanvasModelCatalogEntry } from './legacy-image-prompts'
import { useModels } from '@renderer/core/engine/model-store'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { dismissOutsideOverlays, wasDismissedByOverlay } from '@renderer/ui/overlay'
import { CanvasImageViewer } from './CanvasImageViewer'
import { CanvasPromptInspector, type ImageDetailRow } from './CanvasPromptInspector'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useFinalAssetUrl, useFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { Dialog } from '@renderer/ui/Dialog'
import { FinalResult as FinalResultPreview } from '../artifacts/FinalResult'
import { FileGlyph } from '../explorer/FileGlyph'
import { canvasImageLinks, centerCamera, fitCamera, isRemovableImageFrame, MAX_CANVAS_NODES, MAX_NOTE_LENGTH, MAX_ZOOM, MIN_ZOOM, zoomCamera, type CanvasBoard, type CanvasCamera, type CanvasImage, type CanvasImageFrame, type CanvasMedia, type CanvasNode, type CanvasNote, type CanvasPoint } from './canvas-board'
import { canvasEdgePath } from './canvas-edge'
import { CanvasMediaWorkflow } from './CanvasMediaWorkflow'
import './session-canvas.css'

type Size = { width: number; height: number }
const imageKey = (node: CanvasImage): string => {
  const { assetId, sha256 } = node.result.items[0]
  return JSON.stringify([node.result.runId, assetId, sha256])
}
type Preview = { board: CanvasBoard } & ({ kind: 'camera'; camera: CanvasCamera } | { kind: 'node'; id: string; point: CanvasPoint })
interface Gesture {
  id: number; capture: HTMLElement; start: CanvasPoint; camera: CanvasCamera; node?: CanvasNode; moved: boolean; primary: boolean
}
const interactive = 'button, textarea, input, select, a[href], [contenteditable="true"]'

const generatedImageName = /^图片-\d{4}-\d{2}-\d{2}-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(?:png|jpg|webp)$/i

function imageCaption(node: CanvasImage): string {
  const { name } = node.result.items[0]
  // A user may upload a file with any name, including a copy of an older generation.
  if (!generatedImageName.test(name) || (node.input ? !node.upstream : node.result.presentation !== 'generated-image')) return name
  if (node.input) return '参考原图'
  const frame = node.result.items[0].imageFrame
  if (frame && frame.index > 1) return `第 ${frame.index} 帧`
  const count = node.result.imageInputs?.length ?? 0
  return count > 1 ? '合成结果' : count === 1 ? '编辑结果' : '生成原图'
}

function imageSourceDescription(node: CanvasImage): string | undefined {
  if (node.input) return node.upstream ? '来自当前会话的参考原图。' : '作为参考使用的上传图片。'
  const inputs = node.result.imageInputs
  if (!inputs?.length) return undefined
  const names = inputs.map(item => item.sourceImage && generatedImageName.test(item.name) ? '会话原图' : item.name)
  return `由 ${inputs.length} 张参考图${inputs.length > 1 ? '合成' : '编辑'}：${names.join('、')}。`
}

function NodeImage({ node, setExpanded, onDecode }: { node: CanvasImage; setExpanded: (open: boolean) => void; onDecode?: (node: CanvasImage, image: HTMLImageElement) => void }): JSX.Element {
  const item = node.result.items[0]
  const { asset, current, error, retry } = useFinalResultAsset(node.result, item, true)
  const src = useFinalAssetUrl(asset), [badUrl, setBadUrl] = useState('')
  const image = useRef<HTMLImageElement>(null)
  useLayoutEffect(() => {
    if (image.current?.complete) onDecode?.(node, image.current)
  }, [node, onDecode, src])
  const failure = error || (src && badUrl === src ? '图片暂时无法显示' : '')
  return <>
    <div className="session-canvas__image-area">
      {failure ? <div className="session-canvas__image-state" role="status"><span>{failure}</span>
        {current && <button type="button" onClick={() => { setBadUrl(''); retry() }}>重新加载图片</button>}</div>
        : src ? <img ref={image} alt={item.name} src={src} draggable={false} decoding="async" onError={() => setBadUrl(src)}
          onLoad={event => onDecode?.(node, event.currentTarget)} />
        : <div className="session-canvas__image-state" role="status"><Spinner />正在加载图片…</div>}
      {src && current && !failure && <button type="button" className="session-canvas__original" data-open-original aria-label={`查看原图：${item.name}`} title="查看原图" onClick={() => setExpanded(true)}><Icon name="magnify" size={14} /></button>}
    </div>

  </>
}

const frameLabel = { queued: '等待生成', running: '正在生成', succeeded: '正在载入原图', failed: '未能生成', cancelled: '已取消', skipped: '未执行' } as const

function imageDetails(
  node: CanvasImage | CanvasImageFrame,
  size: Size | undefined,
  messages: readonly ChatMessage[],
  models: readonly CanvasModelCatalogEntry[]
): ImageDetailRow[] {
  if (node.kind === 'image-frame') return [
    { label: '帧号', value: `第 ${node.index} 帧` },
    { label: '状态', value: frameLabel[node.state] },
    ...(node.error ? [{ label: '原因', value: node.error }] : [])
  ]
  const { result } = node
  const item = result.items[0], frame = item.imageFrame
  const format = item.mimeType === 'image/webp' ? 'WebP' : item.mimeType.slice('image/'.length).toUpperCase()
  const rows: ImageDetailRow[] = [
    { label: '文件名', value: item.name },
    { label: '格式', value: <span title={item.mimeType}>{format}</span> },
    { label: '文件大小', value: <span title={`${item.size.toLocaleString()} 字节`}>{formatSize(item.size)}</span> }
  ]
  if (size) rows.push({ label: '像素尺寸', value: `${size.width} × ${size.height}` })
  if (node.input) {
    rows.push({ label: '来源', value: node.upstream ? '会话原图的参考快照' : '参考图快照' })
    return rows
  }
  if (!isGeneratedImageOutput(result, item)) return rows
  const usedModel = imageUsedModel(result, messages, models)
  if (usedModel) rows.push({ label: '使用模型', value: usedModel.title ? <span title={usedModel.title}>{usedModel.label}</span> : usedModel.label })
  if (frame) rows.push({ label: '帧号', value: `第 ${frame.index} 帧` }, { label: '状态', value: '已生成' })
  const inputs = result.imageInputs ?? []
  if (inputs.length) rows.push({ label: `实际参考图（${inputs.length}）`, value: <ol>{inputs.map(input =>
    <li key={input.assetId}>{input.name}{input.sourceImage ? ' · 会话原图' : ''}</li>)}</ol> })
  else if (frame) rows.push({ label: '实际参考图', value: '未使用参考图' })
  const published = formatTimestamp(result.publishedAt)
  if (published) rows.push({ label: '成果发布时间', value: published })
  const answer = messages.find(message => message.id === result.assistantMessageId && message.finalResult?.sessionId === result.sessionId)
  const tool = answer && imageToolTiming(answer, item)
  const toolDuration = formatElapsedDuration(tool?.durationMs)
  if (toolDuration) rows.push({ label: tool?.batch ? '出图工具耗时（整批）' : '出图工具耗时', value: toolDuration })
  const turn = imageTurnDetails(messages, result), duration = formatElapsedDuration(turn.durationMs)
  if (duration) rows.push({ label: '本轮耗时', value: duration })
  if (turn.tokens !== undefined) rows.push({ label: '本轮 Token',
    value: <span title="会话用量可能包含估算，不代表单张图片的用量。">{turn.tokens.toLocaleString()}{turn.partialTokens ? '（部分用量）' : ''}</span> })
  return rows
}

const isRemovableNode = (node: CanvasNode): boolean => node.kind !== 'image-frame' || isRemovableImageFrame(node)

function FrameContents({ node, visible, selected, onRemove }: { node: CanvasImageFrame; visible: boolean; selected: boolean; onRemove?: () => void }): JSX.Element {
  return <><div className="session-canvas__frame-body" title={node.error}>
    {node.state === 'running' || node.state === 'succeeded' ? <Spinner size={21}/> : <Icon name="image" size={22}/>}
    <span>{frameLabel[node.state]}</span>
  </div><div className="session-canvas__caption"><Icon name="image" size={14}/><span>第 {node.index} 帧</span>
    {visible && onRemove && <RemoveButton className={selected ? undefined : 'session-canvas__more'} onRemove={onRemove} />}</div></>
}

function RemoveButton({ onRemove, className }: { onRemove: () => void; className?: string }): JSX.Element {
  return <button type="button" className={className ? `session-canvas__node-action ${className}` : 'session-canvas__node-action'} aria-label="从画布移除" title="从画布移除，可撤销" onClick={onRemove}><Icon name="close" size={14} /></button>
}

function ImageContents({ node, visible, selected, expanded, setExpanded, onDecode, onRemove, onMenu }: { node: CanvasImage; visible: boolean; selected: boolean; expanded: boolean; setExpanded: (open: boolean) => void; onDecode: (node: CanvasImage, image: HTMLImageElement) => void; onRemove: () => void; onMenu: (el: HTMLElement) => void }): JSX.Element {
  const item = node.result.items[0]
  return <>
    {visible || expanded ? <NodeImage key={imageKey(node)} node={node} setExpanded={setExpanded} onDecode={selected ? onDecode : undefined} /> : <div className="session-canvas__image-area" />}
    <div className="session-canvas__caption" title={item.name}><Icon name="image" size={14} /><span>{imageCaption(node)}</span>
      {visible && <button type="button" className="session-canvas__node-action session-canvas__more" aria-haspopup="menu" aria-label={`图片操作：${item.name}`} title="图片操作" onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={15} /></button>}
      {selected && <RemoveButton onRemove={onRemove} />}</div>
  </>
}

function MediaContents({ node, visible, selected, onPreview, onRemove }: { node: CanvasMedia; visible: boolean; selected: boolean; onPreview?: () => void; onRemove: () => void }): JSX.Element {
  const item = node.result.items[0]
  return <>
    <div className="session-canvas__media"><FileGlyph name={`asset.${node.format}`} size={32} />
      <span title={`${item.size.toLocaleString()} 字节`}>{node.format.toUpperCase()} · {formatSize(item.size)}</span></div>
    <div className="session-canvas__caption" title={item.name}><span>{item.name}</span>
      {visible && <button type="button" className="session-canvas__media-open" aria-haspopup="dialog" aria-label={`预览 ${item.name}`} disabled={!onPreview} onClick={onPreview}>预览</button>}
      {selected && <RemoveButton onRemove={onRemove} />}
    </div>
  </>
}

function NoteContents({ board, node, visible, selected, onRemove, onPrepare }: { board: CanvasBoard; node: CanvasNote; visible: boolean; selected: boolean; onRemove: () => void; onPrepare: (text: string) => void }): JSX.Element {
  return <>
    <div className="session-canvas__note-title" data-note-handle title="拖动便签"><Icon name="pencil" size={14} /><span>便签</span>{selected && <RemoveButton onRemove={onRemove} />}</div>
    <textarea aria-label="便签内容" tabIndex={visible ? 0 : -1} placeholder="写下画面、风格或待修改的地方…" value={node.text} maxLength={MAX_NOTE_LENGTH} onChange={event => board.typeNote(node.id, event.currentTarget.value)} onBlur={() => board.flush()} />
    {selected && <button type="button" aria-label="用便签准备出图" className="session-canvas__prepare" title="把便签文字放入对话输入框" disabled={!node.text.trim()} onClick={() => onPrepare(node.text.trim())}><Icon name="sparkles" size={13} /><span>准备出图</span><Icon name="chevron-right" size={12} /></button>}
  </>
}

/** Drag and wheel previews belong to the viewport. Commit only the finished motion so moving a pointer doesn't continually serialize every note. */
export function SessionCanvas({ board, sessionId, messages, onPrepare, onAttach, imageEditBaseStatus, mediaReady }: {
  board: CanvasBoard; sessionId: string; messages: readonly ChatMessage[]; onPrepare: (text: string) => void
  onAttach: (result: FinalResult, role?: 'base') => Promise<void>; imageEditBaseStatus: 'checking' | 'supported' | 'unavailable'; mediaReady: boolean
}): JSX.Element {
  const state = useSyncExternalStore(board.subscribe, board.snapshot)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [openedMedia, setOpenedMedia] = useState<{ board: CanvasBoard; source: number; id: string } | null>(null)
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [pendingWorkflowImport, setPendingWorkflowImport] = useState<CanvasImage | null>(null)
  const canvasImages = useMemo(() => state.nodes.filter((n): n is CanvasImage => n.kind === 'image'), [state.nodes])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [decoded, setDecoded] = useState<{ board: CanvasBoard; key: string; size: Size }>()
  const onDecode = useCallback((node: CanvasImage, image: HTMLImageElement): void => {
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height || board.snapshot().selection !== node.id) return
    const key = imageKey(node)
    setDecoded(previous => previous?.board === board && previous.key === key &&
      previous.size.width === width && previous.size.height === height ? previous : { board, key, size: { width, height } })
  }, [board])
  const marker = `canvas-arrow-${useId().replace(/[^a-z0-9_-]/gi, '')}`
  const links = useMemo(() => canvasImageLinks(state.nodes), [state.nodes])
  const [menu, setMenu] = useState<{ board: CanvasBoard; node: CanvasImage | CanvasImageFrame; x: number; y: number; anchor?: HTMLElement | null; seq: number } | null>(null)
  const menuSeq = useRef(0)
  const viewport = useRef<HTMLDivElement>(null), [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const pending = useRef<Preview | null>(null), [preview, setPreview] = useState<Preview | null>(null)
  const gesture = useRef<Gesture | null>(null), [dragging, setDragging] = useState(false)
  const frame = useRef<number | undefined>(undefined), wheelTimer = useRef<number | undefined>(undefined)
  const focusNewNote = useRef(false), suppressDoubleClick = useRef(0)
  const [undoBoard, setUndoBoard] = useState<CanvasBoard | null>(null)
  const [previousBoard, setPreviousBoard] = useState(board)
  if (previousBoard !== board) {
    setPreviousBoard(board); setPreview(null); setDragging(false); setUndoBoard(null); setMenu(null); setExpandedId(null); setPendingWorkflowImport(null)
  }
  const activeMedia = openedMedia?.board === board && openedMedia.source === source && mediaReady
    ? state.nodes.find((node): node is CanvasMedia => node.kind === 'media' && node.id === openedMedia.id) : undefined
  if (openedMedia && !activeMedia) setOpenedMedia(null)
  const openMedia = (node: CanvasMedia): void => {
    if (mediaReady && source === getEngineSource()) setOpenedMedia({ board, source, id: node.id })
  }
  const local = preview?.board === board ? preview : null
  const camera = local?.kind === 'camera' ? local.camera : state.camera
  const center = (): CanvasPoint => ({ x: size.width / 2, y: size.height / 2 })

  const paint = useCallback((next: Preview): void => {
    pending.current = next
    if (frame.current === undefined) frame.current = requestAnimationFrame(() => { frame.current = undefined; setPreview(pending.current) })
  }, [])
  const settle = useCallback((commit: boolean, updateView = true): void => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    if (wheelTimer.current !== undefined) window.clearTimeout(wheelTimer.current)
    frame.current = undefined; wheelTimer.current = undefined
    const last = pending.current; pending.current = null
    if (commit && last) {
      if (last.kind === 'camera') last.board.setCamera(last.camera)
      else last.board.move(last.id, last.point)
    }
    if (updateView) setPreview(null)
  }, [])
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = (): void => {
      const { clientWidth: width, clientHeight: height } = element
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height })
    }
    measure(); const observer = new ResizeObserver(measure); observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    // These events may precede pointerup, blur, the next animation frame or the note save timer.
    const finish = (updateView: boolean): void => {
      const active = gesture.current; gesture.current = null
      if (active?.capture.hasPointerCapture(active.id)) active.capture.releasePointerCapture(active.id)
      settle(true, updateView)
      board.flush()
      if (updateView) setDragging(false)
    }
    const pageHide = (): void => finish(true)
    const visibility = (): void => { if (document.visibilityState === 'hidden') finish(true) }
    window.addEventListener('beforeunload', pageHide)
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('beforeunload', pageHide)
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', visibility)
      focusNewNote.current = false; finish(false)
    }
  }, [board, settle])
  useLayoutEffect(() => {
    const element = viewport.current, node = state.nodes.find(item => item.id === state.selection)
    const autoFit = state.fitLineageOnReveal === state.reveal
    if (!element || (!node && !autoFit) || !size.width || !size.height || !element.getClientRects().length || !board.consumeReveal(state.reveal)) return
    // A result can arrive during a drag or zoom. The active pointer always owns the viewport.
    if (gesture.current || pending.current) return
    if (autoFit) { board.setCamera(fitCamera(state.nodes, size), true); return }
    if (!node) return
    const view = state.camera, x = view.x + node.x * view.zoom, y = view.y + node.y * view.zoom
    const tooSmall = Math.min(node.width, node.height) * view.zoom < 64 || (focusNewNote.current && view.zoom < 0.8)
    const tooLarge = node.width * view.zoom > size.width - 24 || node.height * view.zoom > size.height - 104
    if (tooSmall || x < 12 || y < 52 || x + node.width * view.zoom > size.width - 12 || y + node.height * view.zoom > size.height - 52) {
      board.setCamera(centerCamera({ ...view, zoom: tooSmall || tooLarge ? fitCamera([node], size).zoom : view.zoom }, node, size), true)
    }
    if (node.kind === 'note' && focusNewNote.current) {
      element.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(node.id)}"] textarea`)?.focus({ preventScroll: true })
    }
    focusNewNote.current = false
  }, [board, state.reveal, state.fitLineageOnReveal, state.selection, state.nodes, state.camera, size])
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const wheel = (event: WheelEvent): void => {
      if (gesture.current || (!(event.ctrlKey || event.metaKey) && event.target instanceof Element && event.target.closest('textarea'))) return
      dismissOutsideOverlays(event.target instanceof Node ? event.target : null)
      event.preventDefault()
      const live = pending.current, cam = live?.board === board && live.kind === 'camera' ? live.camera : board.snapshot().camera
      const rect = element.getBoundingClientRect(), unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1
      const dx = event.deltaX * unit, dy = event.deltaY * unit
      const next = !event.ctrlKey && !event.metaKey && (event.shiftKey || Math.abs(dx) > Math.abs(dy))
        ? { ...cam, x: cam.x - (event.shiftKey && !dx ? dy : dx), y: cam.y - (event.shiftKey ? 0 : dy) }
        : zoomCamera(cam, { x: event.clientX - rect.left, y: event.clientY - rect.top }, cam.zoom * Math.exp(-Math.max(-240, Math.min(240, dy)) * (event.ctrlKey ? 0.008 : 0.003)))
      paint({ board, kind: 'camera', camera: next })
      if (wheelTimer.current !== undefined) window.clearTimeout(wheelTimer.current)
      wheelTimer.current = window.setTimeout(() => settle(true), 140)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [board, paint, settle])

  const nodeElement = (id: string): HTMLElement | null => viewport.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`) ?? null
  const zoom = (factor: number): void => { settle(true); const cam = board.snapshot().camera; board.setCamera(zoomCamera(cam, center(), cam.zoom * factor)) }
  const fit = (): void => { settle(true); board.setCamera(fitCamera(board.snapshot().nodes, size)) }
  const addNote = (): void => {
    settle(true); focusNewNote.current = true
    try { board.addNote() } catch (error) { focusNewNote.current = false; toast.warning(error instanceof Error ? error.message : '无法添加便签。') }
  }
  const remove = (id: string): void => {
    const target = board.snapshot().nodes.find(n => n.id === id)
    if (!target || !isRemovableNode(target)) return
    settle(true); board.remove(id); setUndoBoard(board); viewport.current?.focus({ preventScroll: true })
  }
  const undo = (): void => { try { board.undoRemove(); setUndoBoard(null) } catch (error) { toast.warning(error instanceof Error ? error.message : '无法恢复这项内容。') } }
  const start = (event: PointerEvent<HTMLDivElement>): void => {
    const element = event.currentTarget, target = event.target
    if (wasDismissedByOverlay(event.nativeEvent)) { event.preventDefault(); return }
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1) || !(target instanceof Element) || !element.contains(target) || gesture.current) return
    const shell = target.closest<HTMLElement>('[data-node-id]'), node = event.button === 0 && shell ? board.snapshot().nodes.find(n => n.id === shell.dataset.nodeId) : undefined
    if (node) board.select(node.id)
    if (event.button === 0 && (target.closest(interactive) || (node?.kind === 'note' && !target.closest('[data-note-handle]')))) return
    event.preventDefault(); settle(true)
    const capture = (node && shell) || element
    capture.focus({ preventScroll: true })
    gesture.current = { id: event.pointerId, capture, start: { x: event.clientX, y: event.clientY }, camera: board.snapshot().camera, node, moved: false, primary: event.button === 0 }
    // The image element itself may unmount when a drag takes it out of view.
    capture.setPointerCapture(event.pointerId)
  }
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    const dx = event.clientX - g.start.x, dy = event.clientY - g.start.y
    if (!g.moved && Math.hypot(dx, dy) < 3) return
    if (!g.moved) { g.moved = true; setDragging(true) }
    if (g.node) paint({ board, kind: 'node', id: g.node.id, point: { x: g.node.x + dx / g.camera.zoom, y: g.node.y + dy / g.camera.zoom } })
    else paint({ board, kind: 'camera', camera: { ...g.camera, x: g.camera.x + dx, y: g.camera.y + dy } })
  }
  const end = (event: PointerEvent<HTMLDivElement>, cancel: boolean): void => {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    if (!cancel) move(event)
    gesture.current = null
    if (!cancel && !g.moved && !g.node && g.primary) board.select(null)
    if (g.moved) suppressDoubleClick.current = performance.now() + 350
    settle(!cancel || document.visibilityState === 'hidden'); setDragging(false)
  }
  const keys = (event: KeyboardEvent<HTMLElement>): void => {
    const el = event.target
    if (!(el instanceof Element) || !event.currentTarget.contains(el) || event.nativeEvent.isComposing || event.altKey) return
    const { selection, nodes } = board.snapshot(), node = nodes.find(n => n.id === selection)
    if ((event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) && node && (node.kind === 'image' || (node.kind === 'image-frame' && isRemovableImageFrame(node)))) {
      const bounds = nodeElement(node.id)?.getBoundingClientRect()
      if (bounds) { event.preventDefault(); event.stopPropagation(); setMenu({ board, node, x: bounds.left + 8, y: bounds.top + 8, seq: ++menuSeq.current }) }
      return
    }
    if (el.closest(interactive)) {
      if (el.matches('textarea') && event.key === 'Escape' && node) { event.preventDefault(); event.stopPropagation(); nodeElement(node.id)?.focus({ preventScroll: true }) }
      else if (el.matches('textarea') && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && node?.kind === 'note' && node.text.trim()) { event.preventDefault(); event.stopPropagation(); board.flush(); onPrepare(node.text.trim()) }
      return
    }
    if (event.ctrlKey || event.metaKey) {
      if (!event.shiftKey && event.key.toLowerCase() === 'z' && undoBoard === board) { event.preventDefault(); event.stopPropagation(); undo() }
      return
    }
    const step = event.shiftKey ? 32 : 8
    const delta = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[event.key]
    if (delta) {
      settle(true)
      if (node) board.move(node.id, { x: node.x + delta[0] * step, y: node.y + delta[1] * step })
      else { const cam = board.snapshot().camera; board.setCamera({ ...cam, x: cam.x - delta[0] * step * 4, y: cam.y - delta[1] * step * 4 }) }
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && node && isRemovableNode(node)) remove(node.id)
    else if (event.key === 'Escape' && node) { board.select(null); viewport.current?.focus({ preventScroll: true }) }
    else if (event.key === '+' || event.key === '=') zoom(1.25)
    else if (event.key === '-') zoom(0.8)
    else if (event.key === '0') fit()
    else if (event.key === 'Enter' && node) {
      const item = nodeElement(node.id)
      if (node.kind === 'note') item?.querySelector('textarea')?.focus({ preventScroll: true })
      else if (node.kind === 'image') setExpandedId(node.id)
      else if (node.kind === 'media') openMedia(node)
    } else return
    event.preventDefault(); event.stopPropagation()
  }
  const { models } = useModels()
  const selectedNode = state.nodes.find(n => n.id === state.selection)
  const inspect = selectedNode?.kind === 'image-frame' || selectedNode?.kind === 'image' ? selectedNode : undefined
  const anchor = inspect && (local?.kind === 'node' && local.id === inspect.id ? local.point : inspect)
  const details = useMemo(() => inspect ? imageDetails(inspect,
    inspect.kind === 'image' && decoded?.board === board && decoded.key === imageKey(inspect) ? decoded.size : undefined,
    messages, models) : [], [inspect, decoded, board, messages, models])
  const omitted = [state.omittedImages ? `${state.omittedImages} 张图` : '', state.omittedMedia ? `${state.omittedMedia} 份媒体` : ''].filter(Boolean).join('、')
  const dot = 24 * camera.zoom * 2 ** Math.round(Math.log2(1 / camera.zoom))
  const worldStyle: CSSProperties & { '--canvas-zoom': number } = {
    '--canvas-zoom': camera.zoom, transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`
  }
  return <section className="session-canvas" aria-label="AI 画布" onKeyDown={keys}>
    <div ref={viewport} className={`session-canvas__viewport${dragging ? ' is-dragging' : ''}`} data-testid="ai-canvas-viewport" tabIndex={0} aria-label="画布工作区"
      style={{ backgroundSize: `${dot}px ${dot}px`, backgroundPosition: `${camera.x}px ${camera.y}px` }}
      onPointerDown={start} onPointerMove={move} onPointerUp={e => end(e, false)} onPointerCancel={e => end(e, true)} onLostPointerCapture={e => end(e, true)}
      onDoubleClick={event => {
        const target = event.target
        if (performance.now() < suppressDoubleClick.current || !(target instanceof Element) || !event.currentTarget.contains(target) || target.closest(interactive)) return
        const nodeId = target.closest<HTMLElement>('[data-canvas-node="image"]')?.dataset.nodeId
        if (nodeId) setExpandedId(nodeId)
      }}>
      <div className="session-canvas__world" style={worldStyle}>
        {links.length > 0 && <svg className="session-canvas__links" width="1" height="1" aria-hidden="true">
          <defs><marker id={marker} viewBox="0 0 9 8" markerWidth="9" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 8 4 0 8 1.7 4Z" /></marker></defs>
          {links.map(({ from, to }) => {
            const a = local?.kind === 'node' && local.id === from.id ? { ...from, ...local.point } : from
            const b = local?.kind === 'node' && local.id === to.id ? { ...to, ...local.point } : to
            return <path key={`${from.id}:${to.id}`} data-canvas-edge="" data-from={from.id} data-to={to.id} markerEnd={`url(#${marker})`} d={canvasEdgePath(a, b)} />
          })}
        </svg>}
        {state.nodes.map(node => {
          const { x, y } = local?.kind === 'node' && local.id === node.id ? local.point : node
          const sx = camera.x + x * camera.zoom, sy = camera.y + y * camera.zoom
          const visible = size.width > 0 && size.height > 0 && sx < size.width && sy < size.height && sx + node.width * camera.zoom > 0 && sy + node.height * camera.zoom > 0
          const selected = node.id === state.selection
          const style: CSSProperties = { left: x, top: y, width: node.width, height: node.height }
          return <article key={node.id} className={`session-canvas__node${selected ? ' is-selected' : ''}`} style={style} role="group" tabIndex={visible ? 0 : -1}
            aria-label={node.kind === 'image' ? `图片：${node.result.items[0].name}` : node.kind === 'image-frame' ? `第 ${node.index} 帧：${frameLabel[node.state]}`
              : node.kind === 'media' ? `${node.format === 'mp4' ? '视频' : '音频'}：${node.result.items[0].name}` : '便签'}
            aria-description={node.kind === 'image' ? imageSourceDescription(node) : undefined} data-canvas-node={node.kind} data-node-id={node.id}
            data-frame-index={node.kind === 'image-frame' ? node.index : node.kind === 'image' ? node.result.items[0].imageFrame?.index : undefined}
            data-frame-status={node.kind === 'image-frame' ? node.state : node.kind === 'image' && node.result.items[0].imageFrame ? 'succeeded' : undefined} data-image-role={node.kind === 'image' ? node.input ? 'input' : 'output' : undefined}
            onContextMenu={node.kind === 'image' || (node.kind === 'image-frame' && isRemovableImageFrame(node)) ? event => {
              event.preventDefault(); event.stopPropagation(); board.select(node.id)
              setMenu({ board, node, x: event.clientX, y: event.clientY, seq: ++menuSeq.current })
            } : undefined}
            onFocus={() => board.select(node.id)}>
            {node.kind === 'image' ? <ImageContents node={node} selected={selected && visible} visible={visible} expanded={expandedId === node.id} setExpanded={open => setExpandedId(open ? node.id : null)} onDecode={onDecode} onRemove={() => remove(node.id)}
              onMenu={el => {
                const rect = el.getBoundingClientRect()
                setMenu(previous => previous?.board === board && previous.node.id === node.id && previous.anchor === el
                  ? null : { board, node, x: rect.left, y: rect.bottom + 3, anchor: el, seq: ++menuSeq.current })
              }} />
              : node.kind === 'image-frame' ? <FrameContents node={node} visible={visible} selected={selected && visible} onRemove={isRemovableImageFrame(node) ? () => remove(node.id) : undefined} />
              : node.kind === 'media' ? <MediaContents node={node} selected={selected && visible} visible={visible}
                onPreview={mediaReady ? () => openMedia(node) : undefined} onRemove={() => remove(node.id)} />
              : <NoteContents board={board} node={node} selected={selected && visible} visible={visible} onRemove={() => remove(node.id)} onPrepare={onPrepare} />}
          </article>
        })}
      </div>
      {!state.nodes.length && <div className="session-canvas__empty"><div className="session-canvas__empty-art" aria-hidden="true"><i><Icon name="image" size={25} /></i><i><Icon name="pencil" size={20} /></i></div>
        <strong>这张画布还是空的</strong><span>生成的图片和已发布的 MP4、WAV 会显示在这里。也可以添加便签记下想法。</span></div>}
    </div>
    {inspect && anchor && !menu && !expandedId && <CanvasPromptInspector
      key={inspect.id}
      planned={inspect.kind === 'image-frame' && (inspect.state === 'queued' || inspect.state === 'skipped')}
      showPrompt={inspect.kind === 'image-frame' || (!inspect.input && isGeneratedImageOutput(inspect.result, inspect.result.items[0]))}
      details={details}
      text={inspect.kind === 'image-frame' ? inspect.prompt : inspect.result.items[0].imageFrame?.prompt ?? inspect.legacyPrompt}
      anchor={{ x: camera.x + anchor.x * camera.zoom, y: camera.y + anchor.y * camera.zoom, width: inspect.width * camera.zoom, height: inspect.height * camera.zoom }}
      width={size.width} height={size.height} onClose={() => { board.select(null); viewport.current?.focus({ preventScroll: true }) }} />}
    <div className="session-canvas__tools" role="group" aria-label="画布工具">
      <button type="button" className="session-canvas__add" onClick={addNote} aria-label="添加便签" title="添加便签"><Icon name="file-plus-outline" size={16} /><span>添加便签</span></button>
      <button type="button" className="session-canvas__add" onClick={() => setWorkflowOpen(open => !open)} aria-pressed={workflowOpen} aria-label="短片工作流" title="打开短片执行图与时间线" data-testid="toggle-canvas-workflow"><Icon name="sparkles" size={15} /><span>短片工作流</span></button>
      {state.nodes.length > 1 && <button type="button" aria-label="整理排列" title="自动排列画布上的内容" onClick={() => { board.arrange(); fit() }}><Icon name="sort" size={16} /></button>}
      {undoBoard === board && <button type="button" aria-label="撤销移除" title="撤销移除" onClick={undo}><Icon name="undo" size={16} /></button>}
    </div>
    {workflowOpen && <CanvasMediaWorkflow key={JSON.stringify([source, sessionId])} sessionId={sessionId} canvasImages={canvasImages} pendingImport={pendingWorkflowImport} onConsumedImport={() => setPendingWorkflowImport(null)} onClose={() => setWorkflowOpen(false)} />}
    {expandedId && <CanvasImageViewer key={expandedId} board={board} initialId={expandedId} onClose={() => setExpandedId(null)} />}
    {activeMedia && <Dialog title={activeMedia.result.items[0].name} width={activeMedia.format === 'mp4' ? 960 : 560}
      className={activeMedia.format === 'wav' ? 'modal--final-result-file modal--canvas-audio' : 'modal--final-result-file'}
      open onClose={() => setOpenedMedia(null)}>
      <FinalResultPreview result={activeMedia.result} itemId={activeMedia.result.items[0].id} />
    </Dialog>}
    {(() => {
      const target = menu?.board === board
        ? state.nodes.find((n): n is CanvasImage | CanvasImageFrame => n.id === menu.node.id && (n.kind === 'image' || (n.kind === 'image-frame' && isRemovableImageFrame(n))))
        : undefined
      if (!menu || !target) return null
      return <ContextMenu key={menu.seq} x={menu.x} y={menu.y} anchor={menu.anchor ?? null} ariaLabel={target.kind === 'image' ? '画布图片操作' : '画布帧操作'} onClose={() => setMenu(null)}
        items={target.kind === 'image' ? [
          { id: 'attach', label: '加入会话', icon: <Icon name="plus" size={15} />, onSelect: () => { void onAttach(target.result) } },
          { id: 'image-edit-base', label: '设为本轮底图',
            disabled: imageEditBaseStatus !== 'supported' || !isImageReferenceMime(target.result.items[0].mimeType),
            hint: imageEditBaseStatus === 'checking' ? '正在确认' : imageEditBaseStatus === 'unavailable' ? '当前引擎未确认支持' : undefined,
            onSelect: () => { void onAttach(target.result, 'base') } },
          { id: 'to-workflow', label: '导入短片工作流', icon: <Icon name="sparkles" size={15} />, onSelect: () => { setPendingWorkflowImport(target); setWorkflowOpen(true) } },
          { id: 'view', label: '查看原图', icon: <Icon name="magnify" size={15} />, onSelect: () => setExpandedId(target.id) },
          { id: 'remove', label: '从画布移除', icon: <Icon name="close" size={15} />, onSelect: () => remove(target.id) }
        ] : [
          { id: 'remove', label: '从画布移除', icon: <Icon name="close" size={15} />, onSelect: () => remove(target.id) }
        ]} />
    })()}
    {omitted && !state.saveError && <div className="session-canvas__save-error"><span role="status">还有 {omitted} 暂未放入画布，可在会话中查看。</span>
      <button type="button" className="btn btn--sm" disabled={state.nodes.length >= MAX_CANVAS_NODES} onClick={() => board.retryProjection()}>重新放入</button></div>}
    {state.saveError && <div className="session-canvas__save-error"><Icon name="warning" size={14} /><span role="status">{state.saveError}</span>
      <button type="button" className="btn btn--sm" style={{ flexShrink: 0, whiteSpace: 'nowrap' }} onClick={() => board.flush()}>{board.unsaved ? '重试保存' : '重新读取'}</button></div>}
    <div className="session-canvas__zoom" role="group" aria-label="画布视图">
      <button type="button" aria-label="缩小" title="缩小（−）" disabled={camera.zoom <= MIN_ZOOM} onClick={() => zoom(0.8)}><Icon name="minus" size={15} /></button>
      <output aria-label="缩放比例">{Math.round(camera.zoom * 100)}%</output>
      <button type="button" aria-label="放大" title="放大（+）" disabled={camera.zoom >= MAX_ZOOM} onClick={() => zoom(1.25)}><Icon name="plus" size={15} /></button>
      <button type="button" aria-label="适应全部" title="适应全部（0）" disabled={!state.nodes.length} onClick={fit}><Icon name="fit-screen" size={16} /></button>
    </div>
  </section>
}
