import { useEffect, useRef, useState } from 'react'

const prefix = 'aether.notes.item.v1.'
const activeKey = 'aether.notes.active.v1'
export type Note = { id: string; text: string; pinned: boolean; modified: number; created?: number; lastUsed?: number }
function empty(text = ''): Note {
  const now = Date.now()
  return { id: crypto.randomUUID(), text, pinned: false, modified: now, created: now }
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
        const item: Note = { id: n.id, text: n.text, pinned: n.pinned, modified: n.modified }
        if (Number.isFinite(n.created)) item.created = n.created
        if (Number.isFinite(n.lastUsed)) item.lastUsed = n.lastUsed
        notes.push(item)
      } catch { warning = '部分备忘录无法读取，已保留原始数据' }
    }
  } catch { warning = '无法读取本机备忘录' }
  if (!notes.length) notes.push(empty())
  notes.sort((a,b) => b.modified - a.modified)
  return { notes, active, warning }
}

/** 快捷卡片排序：置顶优先 > 最近使用/插入 > 最新创建 > 最近修改 */
export function rankQuickNotes(notes: readonly Note[], limit = 5): Note[] {
  return notes
    .filter(n => n.text.trim().length > 0)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      const aUsed = a.lastUsed ?? 0
      const bUsed = b.lastUsed ?? 0
      if ((aUsed > 0) !== (bUsed > 0)) return bUsed > 0 ? 1 : -1
      if (aUsed !== bUsed) return bUsed - aUsed
      const aCreated = a.created ?? a.modified
      const bCreated = b.created ?? b.modified
      if (aCreated !== bCreated) return bCreated - aCreated
      return b.modified - a.modified
    })
    .slice(0, limit)
}

export function loadQuickNotes(limit = 5): Note[] {
  return rankQuickNotes(load().notes, limit)
}

export function recordNoteUsed(id: string): void {
  try {
    const raw = localStorage.getItem(prefix + id)
    if (!raw) return
    const n = JSON.parse(raw)
    if (typeof n?.id !== 'string' || n.id !== id) return
    localStorage.setItem(prefix + id, JSON.stringify({ ...n, lastUsed: Date.now() }))
  } catch { /* Ignore storage errors for optional usage timestamp. */ }
}

export function setActiveNoteId(id: string): void {
  try { localStorage.setItem(activeKey, id) } catch { /* Optional selection. */ }
}

/** Persist a new note directly from outside the Notes panel (e.g. conversation selection menu). */
export function createQuickNote(rawText: string): Note | null {
  const text = rawText.replace(/\r\n/g, '\n').trim()
  if (!text) return null
  const next = empty(text)
  try {
    localStorage.setItem(prefix + next.id, JSON.stringify(next))
    localStorage.setItem(activeKey, next.id)
    return next
  } catch {
    return null
  }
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
  function updateById(targetId: string, patch: Partial<Pick<Note, 'text' | 'pinned'>>) {
    if (targetId === note.id) return update(patch)
    const target = notes.find(n => n.id === targetId)
    if (!target) return
    const next = { ...target, ...patch, modified: Date.now() }
    try {
      if (next.text || next.pinned) localStorage.setItem(prefix + next.id, JSON.stringify(next))
      else localStorage.removeItem(prefix + next.id)
      setError('')
    } catch {
      setError('保存失败，请先复制备份，释放本机空间后重试')
      return
    }
    setNotes([next, ...notes.filter(n => n.id !== targetId)])
  }
  function markUsed(targetId = note.id) {
    const target = notes.find(n => n.id === targetId)
    if (!target) return
    const next = { ...target, lastUsed: Date.now() }
    if (pending.current?.id === targetId) pending.current = next
    try {
      if (next.text || next.pinned) localStorage.setItem(prefix + next.id, JSON.stringify(next))
    } catch { /* Ignore optional usage timestamp failure. */ }
    setNotes(prev => prev.map(n => n.id === targetId ? next : n))
  }
  function createWithText(text: string) {
    if (!flush()) return false
    const next = empty(text)
    try {
      if (next.text) localStorage.setItem(prefix + next.id, JSON.stringify(next))
      setError('')
    } catch {
      setError('保存失败，请先复制备份，释放本机空间后重试')
      return false
    }
    setNotes([next, ...notes.filter(n => n.text || n.pinned)])
    setId(next.id)
    return true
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
  function remove(targetId = note.id) {
    const isActive = targetId === note.id
    try { localStorage.removeItem(prefix + targetId) } catch { setError('删除失败，本机数据未更改'); return false }
    if (pending.current?.id === targetId) {
      clearTimeout(timer.current)
      pending.current = null
    }
    setError('')
    const rest = notes.filter(n => n.id !== targetId)
    setNotes(rest.length ? rest : [empty()])
    if (isActive) setId('')
    return true
  }
  return { notes, note, update, updateById, markUsed, createWithText, select, remove, flush, error, warning: initial.warning }
}
