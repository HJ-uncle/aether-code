import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent } from 'react'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { useFinalAssetUrl, useFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { centerCamera, fitCamera, MAX_NOTE_LENGTH, MAX_ZOOM, MIN_ZOOM, zoomCamera, type CanvasBoard, type CanvasCamera, type CanvasImage, type CanvasNode, type CanvasNote, type CanvasPoint } from './canvas-board'
import './session-canvas.css'

type Size = { width: number; height: number }
type Preview = { board: CanvasBoard } & ({ kind: 'camera'; camera: CanvasCamera } | { kind: 'node'; id: string; point: CanvasPoint })
interface Gesture {
  id: number; capture: HTMLElement; start: CanvasPoint; camera: CanvasCamera; node?: CanvasNode; moved: boolean; primary: boolean
}
const interactive = 'button, textarea, input, select, a[href], [contenteditable="true"]'

function NodeImage({ node, expanded, setExpanded }: { node: CanvasImage; expanded: boolean; setExpanded: (open: boolean) => void }): JSX.Element {
  const item = node.result.items[0]
  const { asset, current, error, retry } = useFinalResultAsset(node.result, item, true)
  const src = useFinalAssetUrl(asset), [badUrl, setBadUrl] = useState('')
  const failure = error || (src && badUrl === src ? '图片暂时无法显示' : '')
  return <>
    <div className="session-canvas__image-area">
      {failure ? <div className="session-canvas__image-state" role="status"><span>{failure}</span>
        {current && <button type="button" onClick={() => { setBadUrl(''); retry() }}>重新加载图片</button>}</div>
        : src ? <img alt={item.name} src={src} draggable={false} decoding="async" onError={() => setBadUrl(src)} />
        : <div className="session-canvas__image-state" role="status"><Spinner />正在加载图片…</div>}
      {src && current && !failure && <button type="button" className="session-canvas__original" data-open-original aria-label={`查看原图：${item.name}`} title="查看原图" onClick={() => setExpanded(true)}><Icon name="magnify" size={14} /></button>}
    </div>
    {expanded && src && current && !failure && <ImageViewerDialog src={src} title={item.name} filePath={item.path} imageIdentity={item.assetId} onClose={() => setExpanded(false)} />}
  </>
}

function RemoveButton({ onRemove }: { onRemove: () => void }): JSX.Element {
  return <button type="button" className="session-canvas__node-action" aria-label="从画布移除" title="从画布移除，可撤销" onClick={onRemove}><Icon name="close" size={14} /></button>
}

function ImageContents({ node, visible, selected, onRemove }: { node: CanvasImage; visible: boolean; selected: boolean; onRemove: () => void }): JSX.Element {
  const [expanded, setExpanded] = useState(false), item = node.result.items[0]
  return <>
    {visible || expanded ? <NodeImage node={node} expanded={expanded} setExpanded={setExpanded} /> : <div className="session-canvas__image-area" />}
    <div className="session-canvas__caption" title={item.name}><Icon name="image" size={14} /><span>{item.name}</span>{selected && <RemoveButton onRemove={onRemove} />}</div>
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
export function SessionCanvas({ board, onPrepare }: { board: CanvasBoard; onPrepare: (text: string) => void }): JSX.Element {
  const state = useSyncExternalStore(board.subscribe, board.snapshot)
  const viewport = useRef<HTMLDivElement>(null), [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const pending = useRef<Preview | null>(null), [preview, setPreview] = useState<Preview | null>(null)
  const gesture = useRef<Gesture | null>(null), [dragging, setDragging] = useState(false)
  const frame = useRef<number | undefined>(undefined), wheelTimer = useRef<number | undefined>(undefined)
  const focusNewNote = useRef(false), suppressDoubleClick = useRef(0)
  const [undoBoard, setUndoBoard] = useState<CanvasBoard | null>(null)
  const [previousBoard, setPreviousBoard] = useState(board)
  if (previousBoard !== board) {
    setPreviousBoard(board); setPreview(null); setDragging(false); setUndoBoard(null)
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
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', visibility)
      focusNewNote.current = false; finish(false)
    }
  }, [board, settle])
  useLayoutEffect(() => {
    const element = viewport.current, node = state.nodes.find(item => item.id === state.selection)
    if (!element || !node || !size.width || !size.height || !element.getClientRects().length || !board.consumeReveal(state.reveal)) return
    gesture.current = null; settle(false); setDragging(false)
    const view = state.camera, x = view.x + node.x * view.zoom, y = view.y + node.y * view.zoom
    const tooSmall = Math.min(node.width, node.height) * view.zoom < 64 || (focusNewNote.current && view.zoom < 0.8)
    const tooLarge = node.width * view.zoom > size.width - 24 || node.height * view.zoom > size.height - 104
    if (tooSmall || x < 12 || y < 52 || x + node.width * view.zoom > size.width - 12 || y + node.height * view.zoom > size.height - 52) {
      board.setCamera(centerCamera({ ...view, zoom: tooSmall || tooLarge ? fitCamera([node], size).zoom : view.zoom }, node, size))
    }
    if (node.kind === 'note' && focusNewNote.current) {
      element.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(node.id)}"] textarea`)?.focus({ preventScroll: true })
    }
    focusNewNote.current = false
  }, [board, state.reveal, state.selection, state.nodes, state.camera, size, settle])
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const wheel = (event: WheelEvent): void => {
      if (gesture.current || (!(event.ctrlKey || event.metaKey) && event.target instanceof Element && event.target.closest('textarea'))) return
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
  const remove = (id: string): void => { settle(true); board.remove(id); setUndoBoard(board); viewport.current?.focus({ preventScroll: true }) }
  const undo = (): void => { try { board.undoRemove(); setUndoBoard(null) } catch (error) { toast.warning(error instanceof Error ? error.message : '无法恢复这项内容。') } }
  const start = (event: PointerEvent<HTMLDivElement>): void => {
    const element = event.currentTarget, target = event.target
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
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && node) remove(node.id)
    else if (event.key === 'Escape' && node) { board.select(null); viewport.current?.focus({ preventScroll: true }) }
    else if (event.key === '+' || event.key === '=') zoom(1.25)
    else if (event.key === '-') zoom(0.8)
    else if (event.key === '0') fit()
    else if (event.key === 'Enter' && node) {
      const item = nodeElement(node.id)
      if (node.kind === 'note') item?.querySelector('textarea')?.focus({ preventScroll: true })
      else item?.querySelector<HTMLButtonElement>('[data-open-original]')?.click()
    } else return
    event.preventDefault(); event.stopPropagation()
  }
  const dot = 24 * camera.zoom * 2 ** Math.round(Math.log2(1 / camera.zoom))
  return <section className="session-canvas" aria-label="AI 画布" onKeyDown={keys}>
    <div ref={viewport} className={`session-canvas__viewport${dragging ? ' is-dragging' : ''}`} data-testid="ai-canvas-viewport" tabIndex={0} aria-label="画布工作区"
      style={{ backgroundSize: `${dot}px ${dot}px`, backgroundPosition: `${camera.x}px ${camera.y}px` }}
      onPointerDown={start} onPointerMove={move} onPointerUp={e => end(e, false)} onPointerCancel={e => end(e, true)} onLostPointerCapture={e => end(e, true)}
      onDoubleClick={event => {
        const target = event.target
        if (performance.now() < suppressDoubleClick.current || !(target instanceof Element) || !event.currentTarget.contains(target) || target.closest(interactive)) return
        target.closest('[data-canvas-node="image"]')?.querySelector<HTMLButtonElement>('[data-open-original]')?.click()
      }}>
      <div className="session-canvas__world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}>
        {state.nodes.map(node => {
          const { x, y } = local?.kind === 'node' && local.id === node.id ? local.point : node
          const sx = camera.x + x * camera.zoom, sy = camera.y + y * camera.zoom
          const visible = size.width > 0 && size.height > 0 && sx < size.width && sy < size.height && sx + node.width * camera.zoom > 0 && sy + node.height * camera.zoom > 0
          const selected = node.id === state.selection
          const style: CSSProperties = { left: x, top: y, width: node.width, height: node.height }
          return <article key={node.id} className={`session-canvas__node${selected ? ' is-selected' : ''}`} style={style} role="group" tabIndex={visible ? 0 : -1}
            aria-label={node.kind === 'image' ? `图片：${node.result.items[0].name}` : '便签'} data-canvas-node={node.kind} data-node-id={node.id}
            onFocus={() => board.select(node.id)}>
            {node.kind === 'image' ? <ImageContents node={node} selected={selected && visible} visible={visible} onRemove={() => remove(node.id)} />
              : <NoteContents board={board} node={node} selected={selected && visible} visible={visible} onRemove={() => remove(node.id)} onPrepare={onPrepare} />}
          </article>
        })}
      </div>
      {!state.nodes.length && <div className="session-canvas__empty"><div className="session-canvas__empty-art" aria-hidden="true"><i><Icon name="image" size={25} /></i><i><Icon name="pencil" size={20} /></i></div>
        <strong>这张画布还是空的</strong><span>把会话中的图片加入画布，或添加一张便签记下想法。</span></div>}
    </div>
    <div className="session-canvas__tools" role="group" aria-label="画布工具">
      <button type="button" className="session-canvas__add" onClick={addNote} aria-label="添加便签" title="添加便签"><Icon name="file-plus-outline" size={16} /><span>添加便签</span></button>
      {state.nodes.length > 1 && <button type="button" aria-label="整理排列" title="自动排列画布上的内容" onClick={() => { board.arrange(); fit() }}><Icon name="sort" size={16} /></button>}
      {undoBoard === board && <button type="button" aria-label="撤销移除" title="撤销移除" onClick={undo}><Icon name="undo" size={16} /></button>}
    </div>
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
