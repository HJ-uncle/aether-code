import { memo, useEffect, useImperativeHandle, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type Ref } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { useFrame } from './useFrame'
import { useNotebook, type Note } from './useNotebook'
import { insertNote } from './insert'
import { useNotePolish } from './polish'
import { computeNoteInlineDiff } from './diff'
import './notes.css'

function Tool({ name, label, action, pressed, disabled }: {
  name: IconName; label: string; action: () => void; pressed?: boolean; disabled?: boolean
}) {
  return <button type="button" aria-label={label} title={name === 'sparkles' ? 'AI 润色：将选中文字或全文发送给模型' : label} aria-pressed={pressed} disabled={disabled} onClick={action}>
    <Icon name={name} size={16} />
  </button>
}

type Preview = { start: number; end: number; original: string; result: string }
const fullDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' })
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })

const Summary = memo(function Summary({ text, modified, pinned }: { text: string; modified: number; pinned: boolean }) {
  const [title, body] = text.slice(0, 220).trimStart().split(/\n(.+)/s)
  return <>
    <strong>{pinned && <Icon name="pin" size={12} />}{title || '新建备忘录'}</strong>
    {body?.trim() && <span>{body.trim()}</span>}
    {text && <time>{shortDate.format(modified)}</time>}
  </>
})

export default function Notes({ panel, close }: { panel: Ref<() => void>; close: (inserted: boolean) => void }) {
  const { frame, handle } = useFrame()
  const book = useNotebook()
  const { note } = book
  const [query, setQuery] = useState('')
  const [list, setList] = useState<boolean>()
  const compact = frame.width < 490
  const visible = compact ? list === true && !book.error : list !== false
  const editor = useRef<HTMLTextAreaElement>(null)
  const confirmBtn = useRef<HTMLButtonElement>(null)
  const [message, setMessage] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; source: 'row' | 'header' | 'clear' } | null>(null)
  const [preview, setPreview] = useState<Preview>()
  const [showDiff, setShowDiff] = useState(true)
  const diffSegments = useMemo(
    () => (preview?.result && showDiff ? computeNoteInlineDiff(preview.original, preview.result) : null),
    [preview, showDiff]
  )
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[]; keepFocus?: boolean } | null>(null)
  const request = useRef<AbortController | null>(null)
  const polish = useNotePolish()
  const blank = !note.text.trim()
  const term = query.trim().toLowerCase()
  const matches = term ? book.notes.filter(n => n.text.toLowerCase().includes(term)) : book.notes
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 5000)
    return () => clearTimeout(timer)
  }, [message])
  useEffect(() => {
    if (!deleteTarget) return
    const frameId = requestAnimationFrame(() => confirmBtn.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frameId)
  }, [deleteTarget])
  function dismiss() { if (book.flush()) close(false) }
  useImperativeHandle(panel, () => dismiss)
  function reset() {
    request.current?.abort()
    setPreview(undefined)
    setDeleteTarget(null)
    setMessage('')
  }
  function requestDelete(target: Note, source: 'row' | 'header') {
    if (deleteTarget?.id === target.id && deleteTarget.source === source) {
      setDeleteTarget(null)
      return
    }
    if (target.id === note.id) reset()
    setDeleteTarget({ id: target.id, source })
  }
  function confirmDelete(targetId: string) {
    if (!book.remove(targetId)) return
    if (targetId === note.id) reset()
    else setDeleteTarget(null)
  }
  function confirmClear(targetId: string) {
    if (targetId === note.id) {
      reset()
      book.update({ text: '' })
      requestAnimationFrame(() => editor.current?.focus())
    } else {
      setDeleteTarget(null)
    }
  }
  function select(id?: string) {
    if (!book.select(id)) return
    reset()
    if (!id) setQuery('')
    if (compact) setList(undefined)
    requestAnimationFrame(() => editor.current?.focus())
  }
  function range() {
    const el = editor.current
    const selected = el && el.selectionStart !== el.selectionEnd
    const start = selected ? el.selectionStart : 0
    const end = selected ? el.selectionEnd : note.text.length
    return { start, end, text: note.text.slice(start, end) }
  }
  async function run() {
    reset()
    const { start, end, text } = range()
    if (!text.trim()) return setMessage('请选中需要润色的文字')
    const controller = new AbortController()
    request.current = controller
    setPreview({ start, end, original: text, result: '' })
    try {
      const result = await polish(text, controller.signal)
      if (controller.signal.aborted) return
      if (result.trim() === text.trim()) {
        setPreview(undefined)
        setMessage('AI 未改动原文')
        editor.current?.focus()
        return
      }
      setPreview({ start, end, original: text, result })
    } catch (error) {
      if (controller.signal.aborted) return
      setPreview(undefined)
      setMessage(error instanceof Error ? error.message : '润色失败，请重试')
    }
  }
  function accept(append: boolean) {
    if (!preview?.result) return
    const { start, end, result } = preview
    const text = append ? `${note.text}\n\n${result}` : note.text.slice(0, start) + result + note.text.slice(end)
    book.update({ text })
    reset()
    requestAnimationFrame(() => {
      const pos = append ? text.length : start + result.length
      editor.current?.focus()
      editor.current?.setSelectionRange(pos, pos)
      if (append && editor.current) editor.current.scrollTop = editor.current.scrollHeight
    })
  }
  function insert(text = range().text, targetId = note.id) {
    if (!book.flush()) return
    const result = insertNote(text)
    if (result.ok) {
      book.markUsed(targetId)
      close(true)
    }
    else setMessage(result.reason ?? '请先打开会话输入框，或使用复制')
  }
  async function copy(text = range().text, targetId = note.id) {
    try {
      await navigator.clipboard.writeText(text)
      book.markUsed(targetId)
      setMessage('已复制')
    }
    catch { setMessage('复制失败，请手动复制') }
  }
  function openRowMenu(event: ReactMouseEvent, item: Note) {
    event.preventDefault()
    const hasText = Boolean(item.text.trim())
    const items: ContextMenuItem[] = [
      { id: 'insert', label: '插入到输入框', disabled: !hasText || !!preview, onSelect: () => insert(item.text, item.id) },
      { id: 'copy', label: '复制全文', disabled: !hasText, onSelect: () => void copy(item.text, item.id) },
      { id: 'pin', label: item.pinned ? '取消置顶' : '置顶', onSelect: () => book.updateById(item.id, { pinned: !item.pinned }) },
      { id: 'duplicate', label: '创建副本', separatorBefore: true, disabled: !hasText, onSelect: () => {
        if (book.createWithText(item.text)) {
          reset()
          requestAnimationFrame(() => editor.current?.focus())
        }
      } },
      { id: 'delete', label: '删除', danger: true, separatorBefore: true, onSelect: () => requestDelete(item, 'row') },
    ]
    setMenu({ x: event.clientX, y: event.clientY, items })
  }
  function openEditorMenu(event: ReactMouseEvent<HTMLTextAreaElement>) {
    event.preventDefault()
    const el = editor.current
    if (!el) return
    const start = el.selectionStart
    const end = el.selectionEnd
    const hasSelection = start !== end
    const selectedText = hasSelection ? note.text.slice(start, end) : ''
    const canEdit = !preview
    const replaceRange = (replacement: string) => {
      const next = note.text.slice(0, start) + replacement + note.text.slice(end)
      setDeleteTarget(null)
      book.update({ text: next })
      requestAnimationFrame(() => {
        const pos = start + replacement.length
        el.focus()
        el.setSelectionRange(pos, pos)
      })
    }
    const paste = async () => {
      try {
        const clip = await navigator.clipboard.readText()
        if (clip) replaceRange(clip)
      } catch {
        setMessage('读取剪贴板失败，请使用快捷键粘贴')
      }
    }
    const items: ContextMenuItem[] = hasSelection ? [
      { id: 'insert-sel', label: '插入选中内容到输入框', disabled: !selectedText.trim() || !!preview, onSelect: () => insert(selectedText, note.id) },
      { id: 'polish-sel', label: 'AI 润色选中内容', disabled: !selectedText.trim() || !!preview, onSelect: () => void run() },
      { id: 'copy-sel', label: '复制', hint: 'Ctrl+C', separatorBefore: true, onSelect: () => void copy(selectedText, note.id) },
      { id: 'cut-sel', label: '剪切', hint: 'Ctrl+X', disabled: !canEdit, onSelect: () => {
        void copy(selectedText, note.id)
        replaceRange('')
      } },
      { id: 'paste', label: '粘贴', hint: 'Ctrl+V', disabled: !canEdit, onSelect: () => void paste() },
      { id: 'split', label: '拆分为新备忘录', separatorBefore: true, disabled: !selectedText.trim(), onSelect: () => {
        if (book.createWithText(selectedText)) {
          reset()
          requestAnimationFrame(() => editor.current?.focus())
        }
      } },
      { id: 'select-all', label: '全选', hint: 'Ctrl+A', separatorBefore: true, onSelect: () => { el.focus(); el.select() } },
    ] : [
      { id: 'insert-all', label: '插入全文到输入框', disabled: blank || !!preview, onSelect: () => insert(note.text, note.id) },
      { id: 'polish-all', label: 'AI 润色全文', disabled: blank || !!preview, onSelect: () => void run() },
      { id: 'copy-all', label: '复制全文', separatorBefore: true, disabled: blank, onSelect: () => void copy(note.text, note.id) },
      { id: 'paste', label: '粘贴', hint: 'Ctrl+V', disabled: !canEdit, onSelect: () => void paste() },
      { id: 'select-all', label: '全选', hint: 'Ctrl+A', separatorBefore: true, disabled: blank, onSelect: () => { el.focus(); el.select() } },
      { id: 'clear', label: '清空正文', danger: true, separatorBefore: true, disabled: blank || !canEdit, onSelect: () => {
        reset()
        setDeleteTarget({ id: note.id, source: 'clear' })
      } },
    ]
    // 文本框失焦会隐藏选区，右键菜单需要保持编辑器焦点让选中区域持续可见。
    setMenu({ x: event.clientX, y: event.clientY, items, keepFocus: true })
  }
  return <section className="notes" style={frame} role="dialog" aria-label="备忘录" onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.stopPropagation()
    if (deleteTarget) setDeleteTarget(null)
    else if (preview) reset()
    else if (term) setQuery('')
    else dismiss()
  }}>
    <div className="notes-frame">
    <header {...handle('')}>
      <Tool name="layout-panel-left" label="备忘录列表" pressed={visible} action={() => setList(visible ? (compact ? undefined : false) : (compact ? true : undefined))} />
      {!compact && <strong>备忘录</strong>}
      <Tool name="sticky-note-plus" label="新建备忘录" action={() => select()} />
      <span className="notes-gap" />
      {!(compact && visible) && <>
      <Tool name="pin-outline" label={note.pinned ? '取消置顶' : '置顶'} pressed={note.pinned} action={() => book.update({ pinned: !note.pinned })} />
      <Tool name="trash" label="删除备忘录" pressed={deleteTarget?.source === 'header'} action={() => requestDelete(note, 'header')} />
      {!preview && <>
        <Tool name="sparkles" label="AI 润色" disabled={blank} action={run} />
        <Tool name="copy" label="复制选中内容或全文" disabled={blank} action={() => void copy()} />
        <button className="notes-main" disabled={blank} onClick={() => insert()} aria-label="插入到输入框" title="插入到输入框（Ctrl / ⌘ + Enter）">插入</button>
      </>}
      </>}
      <Tool name="close" label="关闭备忘录" action={dismiss} />
    </header>
    {(deleteTarget?.source === 'header' || deleteTarget?.source === 'clear') && (
      <div className="notes-delete-popover" role="alertdialog" aria-label={deleteTarget.source === 'clear' ? '确认清空正文' : '确认删除备忘录'}>
        <strong>{deleteTarget.source === 'clear' ? '清空正文？' : '删除此条？'}</strong>
        <button type="button" onClick={() => setDeleteTarget(null)}>取消</button>
        <button ref={confirmBtn} type="button" className="notes-danger" onClick={() => deleteTarget.source === 'clear' ? confirmClear(deleteTarget.id) : confirmDelete(deleteTarget.id)}>
          {deleteTarget.source === 'clear' ? '确认清空' : '确认删除'}
        </button>
      </div>
    )}
    <div className="notes-body">
      {visible && <aside>
        <label><Icon name="search" size={15} /><input type="search" placeholder="搜索备忘录" aria-label="搜索备忘录" value={query} onChange={e => { setDeleteTarget(null); setQuery(e.target.value) }} /></label>
        <div className="notes-scroll">
          {[true,false].map(pinned => {
            const items = matches.filter(n => n.pinned === pinned)
            return items.map(n => deleteTarget?.source === 'row' && deleteTarget.id === n.id ? (
              <div className="notes-row notes-row--confirm" key={n.id} role="alertdialog" aria-label="确认删除备忘录">
                <strong>删除？</strong>
                <button type="button" onClick={() => setDeleteTarget(null)}>取消</button>
                <button ref={confirmBtn} type="button" className="notes-danger" onClick={() => confirmDelete(n.id)}>删除</button>
              </div>
            ) : <div className="notes-row" key={n.id} onContextMenu={event => openRowMenu(event, n)}>
              <button className="notes-item" aria-current={note.id === n.id} onClick={() => select(n.id)} title={fullDate.format(n.modified)}>
                <Summary text={n.text} modified={n.modified} pinned={pinned} />
              </button>
              {n.text.trim() && !preview && <button className="notes-quick" title="插入整篇到输入框" aria-label={`插入全文：${n.text.slice(0, 40).split('\n')[0]}`} onClick={() => insert(n.text, n.id)}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12h13m-5-5 5 5-5 5M20 5v14" />
                </svg>
              </button>}
            </div>)
          })}
          {!matches.length && <p>没有匹配的备忘录</p>}
        </div>
      </aside>}
      <div className="notes-paper" hidden={compact && visible}>
        <textarea key={note.id} autoFocus ref={editor} aria-label="备忘录正文" readOnly={!!preview} value={note.text}
          onContextMenu={openEditorMenu}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && !preview && !blank) {
              event.preventDefault()
              event.stopPropagation()
              if (!event.repeat) insert()
            }
          }}
          placeholder="写下常用需求…" onChange={e => { setDeleteTarget(null); book.update({ text: e.target.value }) }} />
        {book.warning && <p role="alert">{book.warning}</p>}
        {book.error && <p role="alert">{book.error} <button onClick={book.flush}>重试</button></p>}

        {preview && <div className="notes-preview" role="status">
          {!preview.result ? '正在润色…' : diffSegments ? diffSegments.map((segment, index) => (
            segment.type === 'ins' ? <ins key={index}>{segment.text}</ins>
            : segment.type === 'del' ? <del key={index}>{segment.text}</del>
            : <span key={index}>{segment.text}</span>
          )) : preview.result}
        </div>}
        {preview && <div className="notes-actions">
          <button onClick={reset}>取消</button>
          {preview.result && (
            <button type="button" className="notes-diff-toggle" aria-pressed={showDiff} onClick={() => setShowDiff(value => !value)}>
              对比差异
            </button>
          )}
          <span className="notes-gap" />
          <button disabled={!preview.result} onClick={() => accept(true)}>追加到末尾</button>
          <button className="notes-main" disabled={!preview.result} onClick={() => accept(false)}>替换原文</button>
        </div>}
      </div>
    </div>
    {message && <p role="status">{message}</p>}
    </div>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} keepFocus={menu.keepFocus} onClose={() => setMenu(null)} />}
    {['n','s','e','w','ne','nw','se','sw'].map(edge => <div key={edge} className={`notes-edge edge-${edge}`} style={{ cursor: `${edge}-resize` }} {...handle(edge)} />)}
  </section>
}
