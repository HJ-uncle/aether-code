import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent } from 'react'
import type { FinalResult } from '@shared/final-result'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { CanvasImageViewer } from './CanvasImageViewer'
import { CanvasPromptInspector } from './CanvasPromptInspector'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useFinalAssetUrl, useFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { canvasImageLinks, centerCamera, fitCamera, MAX_CANVAS_NODES, MAX_NOTE_LENGTH, MAX_ZOOM, MIN_ZOOM, zoomCamera, type CanvasBoard, type CanvasCamera, type CanvasImage, type CanvasImageFrame, type CanvasNode, type CanvasNote, type CanvasPoint } from './canvas-board'
import { canvasEdgePath } from './canvas-edge'
import './session-canvas.css'

type Size = { width: number; height: number }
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

function NodeImage({ node, setExpanded }: { node: CanvasImage; setExpanded: (open: boolean) => void }): JSX.Element {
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

  </>
}

const frameLabel = { queued: '等待生成', running: '正在生成', succeeded: '正在载入原图', failed: '未能生成', cancelled: '已取消', skipped: '未执行' } as const
function FrameContents({node}: {node: CanvasImageFrame}): JSX.Element {
  return <><div className="session-canvas__frame-body" title={node.error}>
    {node.state === 'running' || node.state === 'succeeded' ? <Spinner size={21}/> : <Icon name="image" size={22}/>}
    <span>{frameLabel[node.state]}</span>
  </div><div className="session-canvas__caption"><Icon name="image" size={14}/><span>第 {node.index} 帧</span></div></>
}

function RemoveButton({ onRemove }: { onRemove: () => void }): JSX.Element {
  return <button type="button" className="session-canvas__node-action" aria-label="从画布移除" title="从画布移除，可撤销" onClick={onRemove}><Icon name="close" size={14} /></button>
}

function ImageContents({ node, visible, selected, expanded, setExpanded, onRemove, onMenu }: { node: CanvasImage; visible: boolean; selected: boolean; expanded: boolean; setExpanded: (open: boolean) => void; onRemove: () => void; onMenu: (el: HTMLElement) => void }): JSX.Element {
  const item = node.result.items[0]
  return <>
    {visible || expanded ? <NodeImage node={node} setExpanded={setExpanded} /> : <div className="session-canvas__image-area" />}
    <div className="session-canvas__caption" title={item.name}><Icon name="image" size={14} /><span>{imageCaption(node)}</span>
      {visible && <button type="button" className="session-canvas__node-action session-canvas__more" aria-haspopup="menu" aria-label={`图片操作：${item.name}`} title="图片操作" onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={15} /></button>}
      {selected && <RemoveButton onRemove={onRemove} />}</div>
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
export function SessionCanvas({ board, onPrepare, onAttach }: { board: CanvasBoard; onPrepare: (text: string) => void; onAttach: (result: FinalResult) => Promise<void> }): JSX.Element {
  const state = useSyncExternalStore(board.subscribe, board.snapshot)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const marker = `canvas-arrow-${useId().replace(/[^a-z0-9_-]/gi, '')}`
  const links = useMemo(() => canvasImageLinks(state.nodes), [state.nodes])
  const [menu, setMenu] = useState<{ board: CanvasBoard; node: CanvasImage; x: number; y: number } | null>(null)
  const viewport = useRef<HTMLDivElement>(null), [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const pending = useRef<Preview | null>(null), [preview, setPreview] = useState<Preview | null>(null)
  const gesture = useRef<Gesture | null>(null), [dragging, setDragging] = useState(false)
  const frame = useRef<number | undefined>(undefined), wheelTimer = useRef<number | undefined>(undefined)
  const focusNewNote = useRef(false), suppressDoubleClick = useRef(0)
  const [undoBoard, setUndoBoard] = useState<CanvasBoard | null>(null)
  const [previousBoard, setPreviousBoard] = useState(board)
  if (previousBoard !== board) {
    setPreviousBoard(board); setPreview(null); setDragging(false); setUndoBoard(null); setMenu(null); setExpandedId(null)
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
    if ((event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) && node?.kind === 'image') {
      const bounds = nodeElement(node.id)?.getBoundingClientRect()
      if (bounds) { event.preventDefault(); event.stopPropagation(); setMenu({ board, node, x: bounds.left + 8, y: bounds.top + 8 }) }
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
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && node) remove(node.id)
    else if (event.key === 'Escape' && node) { board.select(null); viewport.current?.focus({ preventScroll: true }) }
    else if (event.key === '+' || event.key === '=') zoom(1.25)
    else if (event.key === '-') zoom(0.8)
    else if (event.key === '0') fit()
    else if (event.key === 'Enter' && node) {
      const item = nodeElement(node.id)
      if (node.kind === 'note') item?.querySelector('textarea')?.focus({ preventScroll: true })
      else if (node.kind === 'image') setExpandedId(node.id)
    } else return
    event.preventDefault(); event.stopPropagation()
  }
  const selectedNode = state.nodes.find(n => n.id === state.selection)
  const inspect = selectedNode?.kind === 'image-frame' || (selectedNode?.kind === 'image' && !selectedNode.input && selectedNode.result.presentation === 'generated-image') ? selectedNode : undefined
  const anchor = inspect && (local?.kind === 'node' && local.id === inspect.id ? local.point : inspect)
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
            aria-label={node.kind === 'image' ? `图片：${node.result.items[0].name}` : node.kind === 'image-frame' ? `第 ${node.index} 帧：${frameLabel[node.state]}` : '便签'} aria-description={node.kind === 'image' ? imageSourceDescription(node) : undefined} data-canvas-node={node.kind} data-node-id={node.id}
            data-frame-index={node.kind === 'image-frame' ? node.index : node.kind === 'image' ? node.result.items[0].imageFrame?.index : undefined}
            data-frame-status={node.kind === 'image-frame' ? node.state : node.kind === 'image' && node.result.items[0].imageFrame ? 'succeeded' : undefined} data-image-role={node.kind === 'image' ? node.input ? 'input' : 'output' : undefined}
            onContextMenu={node.kind === 'image' ? event => {
              event.preventDefault(); event.stopPropagation(); board.select(node.id)
              setMenu({ board, node, x: event.clientX, y: event.clientY })
            } : undefined}
            onFocus={() => board.select(node.id)}>
            {node.kind === 'image' ? <ImageContents node={node} selected={selected && visible} visible={visible} expanded={expandedId === node.id} setExpanded={open => setExpandedId(open ? node.id : null)} onRemove={() => remove(node.id)}
              onMenu={el => { const rect = el.getBoundingClientRect(); setMenu({ board, node, x: rect.left, y: rect.bottom + 3 }) }} />
              : node.kind === 'image-frame' ? <FrameContents node={node}/> : <NoteContents board={board} node={node} selected={selected && visible} visible={visible} onRemove={() => remove(node.id)} onPrepare={onPrepare} />}
          </article>
        })}
      </div>
      {!state.nodes.length && <div className="session-canvas__empty"><div className="session-canvas__empty-art" aria-hidden="true"><i><Icon name="image" size={25} /></i><i><Icon name="pencil" size={20} /></i></div>
        <strong>这张画布还是空的</strong><span>会话中生成的图片会自动显示在这里。也可以添加便签记下想法。</span></div>}
    </div>
    {inspect && anchor && !menu && !expandedId && <CanvasPromptInspector
      planned={inspect.kind === 'image-frame' && (inspect.state === 'queued' || inspect.state === 'skipped')}
      text={inspect.kind === 'image-frame' ? inspect.prompt : inspect.result.items[0].imageFrame?.prompt ?? inspect.legacyPrompt}
      anchor={{ x: camera.x + anchor.x * camera.zoom, y: camera.y + anchor.y * camera.zoom, width: inspect.width * camera.zoom, height: inspect.height * camera.zoom }}
      width={size.width} height={size.height} onClose={() => { board.select(null); viewport.current?.focus({ preventScroll: true }) }} />}
    <div className="session-canvas__tools" role="group" aria-label="画布工具">
      <button type="button" className="session-canvas__add" onClick={addNote} aria-label="添加便签" title="添加便签"><Icon name="file-plus-outline" size={16} /><span>添加便签</span></button>
      {state.nodes.length > 1 && <button type="button" aria-label="整理排列" title="自动排列画布上的内容" onClick={() => { board.arrange(); fit() }}><Icon name="sort" size={16} /></button>}
      {undoBoard === board && <button type="button" aria-label="撤销移除" title="撤销移除" onClick={undo}><Icon name="undo" size={16} /></button>}
    </div>
    {expandedId && <CanvasImageViewer key={expandedId} board={board} initialId={expandedId} onClose={() => setExpandedId(null)} />}
    {menu?.board === board && state.nodes.some(n => n.id === menu.node.id) && <ContextMenu x={menu.x} y={menu.y} ariaLabel="画布图片操作" onClose={() => setMenu(null)}
      items={[
        { id: 'attach', label: '加入会话', icon: <Icon name="plus" size={15} />, onSelect: () => { void onAttach(menu.node.result) } },
        { id: 'view', label: '查看原图', icon: <Icon name="magnify" size={15} />, onSelect: () => setExpandedId(menu.node.id) },
        { id: 'remove', label: '从画布移除', icon: <Icon name="close" size={15} />, onSelect: () => remove(menu.node.id) }
      ]} />}
    {state.omittedImages > 0 && !state.saveError && <div className="session-canvas__save-error"><span role="status">还有 {state.omittedImages} 张图暂未放入画布，可在会话中查看。</span>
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
