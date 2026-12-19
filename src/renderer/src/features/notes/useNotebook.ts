import { useEffect, useRef, useState } from 'react'

const prefix = 'aether.notes.item.v1.'
const activeKey = 'aether.notes.active.v1'
type Note = { id: string; text: string; pinned: boolean; modified: number }
function empty(): Note {
  return { id: crypto.randomUUID(), text: '', pinned: false, modified: Date.now() }
}
function load() {
  const notes: Note[] = []
  let active = '', warning = ''
  try {
    active = localStorage.getItem(activeKey) || ''
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      try {
        const n = JSON.parse(localStorage.getItem(key) || '')
        if (typeof n.id !== 'string' || prefix + n.id !== key || typeof n.text !== 'string' ||
          typeof n.pinned !== 'boolean' || !Number.isFinite(n.modified)) throw new Error()
        notes.push(n)
      } catch { warning = '部分备忘录无法读取，已保留原始数据' }
    }
  } catch { warning = '无法读取本机备忘录' }
  if (!notes.length) notes.push(empty())
  notes.sort((a,b) => b.modified - a.modified)
  return { notes, active, warning }
}

export function useNotebook() {
  const [initial] = useState(load)
  const [notes, setNotes] = useState(initial.notes)
  const [id, setId] = useState(initial.active)
  const [error, setError] = useState('')
  const note = notes.find(item => item.id === id) || notes[0]
  const pending = useRef<Note | null>(null)
  const timer = useRef<number | undefined>(undefined)
  function flush() {
    clearTimeout(timer.current)
    const n = pending.current
    if (!n) return true
    try {
      if (n.text || n.pinned) localStorage.setItem(prefix + n.id, JSON.stringify(n))
      else localStorage.removeItem(prefix + n.id)
      pending.current = null
      setError('')
      return true
    } catch {
      setError('保存失败，请先复制备份，释放本机空间后重试')
      return false
    }
  }
  useEffect(() => {
    const leave = (event: BeforeUnloadEvent) => { if (!flush()) event.preventDefault() }
    window.addEventListener('beforeunload', leave)
    return () => { window.removeEventListener('beforeunload', leave); flush() }
  }, [])
  useEffect(() => {
    try { localStorage.setItem(activeKey, note.id) } catch { /* Optional selection. */ }
  }, [note.id])
  function update(patch: Partial<Pick<Note, 'text' | 'pinned'>>) {
    const next = { ...note, ...patch, modified: Date.now() }
    setNotes([next, ...notes.filter(n => n.id !== note.id)])
    pending.current = next
    clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, 180)
  }
  function select(target?: string) {
    if (!flush()) return false
    if (target) {
      setNotes(notes.filter(n => n.id === target || n.text || n.pinned))
      setId(target)
    }
    else {
      const next = empty()
      setNotes([next, ...notes.filter(n => n.text || n.pinned)])
      setId(next.id)
    }
    return true
  }
  function remove() {
    try { localStorage.removeItem(prefix + note.id) } catch { setError('删除失败，本机数据未更改'); return false }
    clearTimeout(timer.current)
    pending.current = null
    setError('')
    const rest = notes.filter(n => n.id !== note.id)
    setNotes(rest.length ? rest : [empty()])
    setId('')
    return true
  }
  return { notes, note, update, select, remove, flush, error, warning: initial.warning }
}
