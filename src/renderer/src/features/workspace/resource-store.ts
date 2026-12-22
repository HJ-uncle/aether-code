import { useSyncExternalStore } from 'react'
import { assertSessionFileTarget, paths, type SessionFileTarget } from '@renderer/core/workspace/fs-client'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import type { BrowserTabState } from '@shared/browser'
import type { LocalFileSelection } from '@shared/ipc'
import type { TextPreviewReveal } from '@renderer/core/editor/TextPreview'
import { browserTabInScope } from '@renderer/core/browser/scope'
import { getBrowserPresentationScope } from '@renderer/core/browser/presentation'

export interface WorkspaceFileSelection {
  target: SessionFileTarget
  reveal?: TextPreviewReveal
}

export interface SessionFileResource {
  id: string
  path: string
  name: string
  /** Session target for engine-backed files; null for a user-opened local file. */
  target: SessionFileTarget | null
  /** Browser-owned handle for a file dropped from the desktop. The bytes are
   * read only when that tab becomes visible, so opening several files does not
   * duplicate their contents in the resource store. */
  externalFile?: File
  /** Local path from the bounded historical artifact recovery flow. */
  externalPath?: string
  pickedFile?: LocalFileSelection
  exactPath?: boolean
  reveal?: TextPreviewReveal
}
interface ResourceState {
  files: readonly SessionFileResource[]
  selected: string | null
  reveal: number
}
const EMPTY: ResourceState = Object.freeze({ files: [], selected: null, reveal: 0 })
const sessions = new Map<string, ResourceState>()
const listeners = new Set<() => void>()
let revision = 0
const keyFor = (sessionId: string): string => `${getEngineSource()}:${sessionId}`
const notify = (): void => { for (const listener of listeners) listener() }

// Only lightweight tab descriptors survive selection changes; decoded document
// bytes and renderer workers belong to the one visible preview component.
function releasePickedFile(file: SessionFileResource): void {
  if (file.pickedFile) void window.aether.fs.releasePickedFile(file.pickedFile.token).catch(error => console.warn('无法释放本机文件引用', error))
}

subscribeEngineSource(() => {
  for (const state of sessions.values()) state.files.forEach(releasePickedFile)
  sessions.clear()
  notify()
})
export function getSessionResources(sessionId: string): ResourceState {
  return sessions.get(keyFor(sessionId)) ?? EMPTY
}
export function subscribeSessionResources(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function useSessionResources(sessionId: string): ResourceState {
  return useSyncExternalStore(subscribeSessionResources, () => getSessionResources(sessionId))
}
export function resolvedSessionResourceId(resources: ResourceState, webIds: readonly string[], activeWebId: string | null): string | null {
  if (resources.files.some(file => file.id === resources.selected) || webIds.some(id => `web:${id}` === resources.selected)) return resources.selected
  if (activeWebId && webIds.includes(activeWebId)) return `web:${activeWebId}`
  return resources.files[0]?.id ?? (webIds[0] ? `web:${webIds[0]}` : null)
}
export function sessionResourceBrowserTabs(tabs: readonly BrowserTabState[], sessionId: string): BrowserTabState[] {
  const scope = getBrowserPresentationScope('work', sessionId)
  return tabs.filter(tab => browserTabInScope(tab, scope))
}
function update(sessionId: string, next: ResourceState): void {
  const key = keyFor(sessionId)
  sessions.delete(key)
  sessions.set(key, next)
  while (sessions.size > 64) {
    const oldest = sessions.keys().next().value!
    sessions.get(oldest)?.files.forEach(releasePickedFile)
    sessions.delete(oldest)
  }
  notify()
}
export function openSessionFileResource(path: string, target: SessionFileTarget, selection?: Pick<WorkspaceFileSelection, 'reveal'>): void {
  assertSessionFileTarget(target)
  const previous = getSessionResources(target.sessionId)
  const normalized = path.replace(/\\/g, '/')
  const id = `file:${/^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized}`
  const existing = previous.files.find(file => file.id === id)
  if (!existing && previous.files.length >= 32) throw new Error('此会话已打开 32 个文件，请先关闭不需要的标签。')
  const exactPath = Boolean(selection || (existing?.target?.key === target.key && existing?.exactPath))
  const file = { id, path, name: normalized.split('/').pop() || path, target, exactPath, reveal: selection?.reveal }
  update(target.sessionId, { files: existing ? previous.files.map(item => item.id === id ? file : item) : [...previous.files, file], selected: id, reveal: ++revision })
}

/**
 * A desktop drop owns its own bytes and never becomes an engine workspace target.
 */
export function openExternalSessionFileResource(file: File, sessionId: string): void {
  const name = file.name || '未命名文件'
  const id = `external:${name.toLowerCase()}:${file.size}:${file.lastModified}`
  const previous = getSessionResources(sessionId)
  const existing = previous.files.find(item => item.id === id)
  if (!existing && previous.files.length >= 32) throw new Error('此会话已打开 32 个文件，请先关闭不需要的标签。')
  const resource: SessionFileResource = { id, path: name, name, target: null, externalFile: file }
  update(sessionId, { files: existing ? previous.files.map(item => item.id === id ? resource : item) : [...previous.files, resource], selected: id, reveal: ++revision })
}

export function openExternalSessionPathResource(path: string, sessionId: string, reveal?: TextPreviewReveal): void {
  const normalized = path.replace(/\\/g, '/')
  const id = `external-path:${/^(?:[A-Za-z]:|\\\\)/.test(normalized) ? normalized.toLowerCase() : normalized}`
  const previous = getSessionResources(sessionId)
  const existing = previous.files.find(item => item.id === id)
  if (!existing && previous.files.length >= 32) throw new Error('此会话已打开 32 个文件，请先关闭不需要的标签。')
  const resource: SessionFileResource = {
    id, path, name: normalized.split('/').pop() || path, target: null, externalPath: path, reveal
  }
  update(sessionId, { files: existing ? previous.files.map(item => item.id === id ? resource : item) : [...previous.files, resource], selected: id, reveal: ++revision })
}
export function openPickedSessionFileResource(pickedFile: LocalFileSelection, sessionId: string): void {
  const normalized = pickedFile.path.replace(/\\/g, '/')
  const id = `picked:${/^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized}`
  const previous = getSessionResources(sessionId)
  const existing = previous.files.find(item => item.id === id)
  if (!existing && previous.files.length >= 32) throw new Error('此会话已打开 32 个文件，请先关闭不需要的标签。')
  const file: SessionFileResource = { id, path: pickedFile.path, name: paths.basename(pickedFile.path), target: null, pickedFile }
  if (existing) releasePickedFile(existing)
  update(sessionId, { files: existing ? previous.files.map(item => item.id === id ? file : item) : [...previous.files, file], selected: id, reveal: ++revision })
}

export function selectSessionResource(sessionId: string, id: string): void {
  const previous = getSessionResources(sessionId)
  update(sessionId, { ...previous, selected: id, reveal: ++revision })
}
export function closeSessionResource(sessionId: string, id: string): void {
  const previous = getSessionResources(sessionId)
  const index = previous.files.findIndex(file => file.id === id)
  if (index >= 0) releasePickedFile(previous.files[index]!)
  const files = previous.files.filter(file => file.id !== id)
  update(sessionId, { ...previous, files,
    selected: previous.selected === id ? files[Math.min(Math.max(index, 0), files.length - 1)]?.id ?? null : previous.selected })
}

/** Completion belongs to its captured task even if another task is now visible.
 * External resources and a newer workspace binding retain their own paths. */
export function syncSessionFileOperation(target: SessionFileTarget, from: string, to?: string): void {
  if (target.source !== getEngineSource()) return
  const previous = getSessionResources(target.sessionId)
  let selected = previous.selected, changed = false
  const files = previous.files.flatMap(file => {
    if (file.target?.key !== target.key || !paths.contains(from, file.path)) return [file]
    changed = true
    if (!to) { if (selected === file.id) selected = null; return [] }
    const path = `${to}${file.path.replace(/\\/g, '/').slice(from.replace(/\\/g, '/').length)}`
    const normalized = path.replace(/\\/g, '/')
    const id = `file:${/^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized}`
    if (selected === file.id) selected = id
    return [{ ...file, id, path, name: paths.basename(path) }]
  })
  if (changed) update(target.sessionId, { ...previous, files, selected })
}
