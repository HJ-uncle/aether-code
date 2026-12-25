import { useSyncExternalStore } from 'react'
import { getEngineStorageKey, sessionStorageKey } from '../../../core/engine/source'
import { readOffThreadJson, writeOffThreadJson } from '../../../core/platform/off-thread-storage'
import type { ChatAttachment } from '../../../core/engine/useChat'
import type { ImageEditBase } from '@shared/model-kind'
import type { MediaTurnDraft } from '@renderer/core/engine/media-turn-draft'
import { isStoredMention, mentionToken, type Mention } from './mention-context'
import { storedAttachments } from './attachment-storage'
import { hasNonResourceContent } from './resource-mentions'

const STASH_KEY = 'aether:draftStash'
const HOME_SLOT = '__home__'
export const MAX_STASHED_DRAFTS = 20
const MAX_STASH_SCOPES = 100

export interface StashedDraftEntry {
  id: string
  text: string
  mentions: Mention[]
  attachments: ChatAttachment[]
  imageEditBase?: ImageEditBase | null
  mediaTurnDraft?: MediaTurnDraft
  createdAt: number
  source?: 'composer' | 'queue'
  /** Set when converted from a queued envelope whose frozen model/resource overrides are not stored here. */
  fromQueueSnapshot?: boolean
}

export type StashedDraftInput = Omit<StashedDraftEntry, 'id' | 'createdAt'> & {
  id?: string
  createdAt?: number
}

const EMPTY_LIST: StashedDraftEntry[] = []
const cache = new Map<string, Record<string, StashedDraftEntry[]>>()
const listeners = new Map<string, Set<() => void>>()

function slotOf(taskId: string | null | undefined): string {
  return taskId && taskId.trim() ? taskId : HOME_SLOT
}

function listenerKey(source: string, taskId: string | null | undefined): string {
  return `${source}\0${slotOf(taskId)}`
}

function validImageEditBase(value: unknown): value is ImageEditBase | null {
  if (value === null) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.attachmentId === 'string' && Boolean(record.attachmentId)
}

function sanitizeEntry(value: unknown): StashedDraftEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id) return null
  if (typeof record.text !== 'string') return null
  const mentions = Array.isArray(record.mentions) ? record.mentions.filter(isStoredMention) : []
  const attachments = storedAttachments(record.attachments)
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : Date.now()
  const entry: StashedDraftEntry = {
    id: record.id,
    text: record.text,
    mentions,
    attachments,
    createdAt,
    ...(record.source === 'composer' || record.source === 'queue' ? { source: record.source } : {}),
    ...(record.fromQueueSnapshot === true ? { fromQueueSnapshot: true } : {}),
    ...(validImageEditBase(record.imageEditBase) ? { imageEditBase: record.imageEditBase } : {}),
    ...(record.mediaTurnDraft && typeof record.mediaTurnDraft === 'object' && !Array.isArray(record.mediaTurnDraft)
      ? { mediaTurnDraft: record.mediaTurnDraft as MediaTurnDraft }
      : {})
  }
  return hasStashableDraftContent(entry) ? entry : null
}

function readTable(source: string): Record<string, StashedDraftEntry[]> {
  const cached = cache.get(source)
  if (cached) return cached
  const table: Record<string, StashedDraftEntry[]> = {}
  try {
    const parsed = readOffThreadJson(sessionStorageKey(STASH_KEY, source))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [slot, rawList] of Object.entries(parsed as Record<string, unknown>)) {
        if (!Array.isArray(rawList)) continue
        const items = rawList.map(sanitizeEntry).filter((item): item is StashedDraftEntry => item !== null).slice(0, MAX_STASHED_DRAFTS)
        if (items.length) table[slot] = items
      }
    }
  } catch {
    // Keep empty in-memory table when storage is unavailable or corrupted.
  }
  cache.set(source, table)
  return table
}

function persistTable(source: string, table: Record<string, StashedDraftEntry[]>): void {
  const keys = Object.keys(table)
  while (keys.length > MAX_STASH_SCOPES) {
    const oldest = keys.shift()
    if (oldest !== undefined) delete table[oldest]
  }
  cache.set(source, table)
  try {
    writeOffThreadJson(sessionStorageKey(STASH_KEY, source), table)
  } catch {
    // In-memory stash stays usable even when persistence quota is exceeded.
  }
}

function notify(source: string, taskId: string | null | undefined): void {
  const set = listeners.get(listenerKey(source, taskId))
  if (!set) return
  for (const listener of set) listener()
}

function generateId(): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `stash-${random}`
}

export function hasStashableDraftContent(input: {
  text: string
  mentions: readonly Mention[]
  attachments?: readonly ChatAttachment[]
  imageEditBase?: ImageEditBase | null
  mediaTurnDraft?: MediaTurnDraft
}): boolean {
  if (hasNonResourceContent({ text: input.text, mentions: [...input.mentions] })) return true
  if (input.attachments && input.attachments.length > 0) return true
  if (input.mentions.length > 0) return true
  if (input.imageEditBase !== undefined) return true
  if (input.mediaTurnDraft !== undefined) return true
  return false
}

export function stashedDraftPreview(entry: Pick<StashedDraftEntry, 'text' | 'mentions' | 'attachments'>): string {
  const parts: string[] = []
  let cursor = 0
  for (const mention of entry.mentions) {
    const start = mention.textOffset
    if (start === undefined || !Number.isInteger(start) || start < cursor || !mention.displayText) continue
    const token = mentionToken(mention)
    if (!token || !entry.text.startsWith(token, start)) continue
    parts.push(entry.text.slice(cursor, start), mention.displayText)
    cursor = start + token.length
  }
  parts.push(entry.text.slice(cursor))
  const flattened = parts.join('').replace(/\s+/g, ' ').trim()
  if (flattened) return flattened
  if (entry.attachments.length) return entry.attachments.length === 1 ? entry.attachments[0].name : `${entry.attachments.length} 个附件`
  return '空草稿'
}

export function listStashedDrafts(source = getEngineStorageKey(), taskId: string | null = null): StashedDraftEntry[] {
  const table = readTable(source)
  return table[slotOf(taskId)] ?? EMPTY_LIST
}

export function addStashedDraft(
  source: string,
  taskId: string | null,
  input: StashedDraftInput
): StashedDraftEntry | null {
  const entry: StashedDraftEntry = {
    id: input.id ?? generateId(),
    text: input.text,
    mentions: [...input.mentions],
    attachments: [...input.attachments],
    createdAt: input.createdAt ?? Date.now(),
    ...(input.source ? { source: input.source } : {}),
    ...(input.fromQueueSnapshot ? { fromQueueSnapshot: true } : {}),
    ...(input.imageEditBase !== undefined ? { imageEditBase: input.imageEditBase } : {}),
    ...(input.mediaTurnDraft !== undefined ? { mediaTurnDraft: input.mediaTurnDraft } : {})
  }
  if (!hasStashableDraftContent(entry)) return null
  const table = readTable(source)
  const slot = slotOf(taskId)
  const current = table[slot] ?? []
  const next = [entry, ...current.filter(item => item.id !== entry.id)].slice(0, MAX_STASHED_DRAFTS)
  delete table[slot]
  table[slot] = next
  persistTable(source, table)
  notify(source, taskId)
  return entry
}

export function insertStashedDraftAt(
  source: string,
  taskId: string | null,
  index: number,
  entry: StashedDraftEntry
): void {
  const table = readTable(source)
  const slot = slotOf(taskId)
  const current = table[slot] ?? []
  const filtered = current.filter(item => item.id !== entry.id)
  const clamped = Math.max(0, Math.min(index, filtered.length))
  filtered.splice(clamped, 0, entry)
  delete table[slot]
  table[slot] = filtered.slice(0, MAX_STASHED_DRAFTS)
  persistTable(source, table)
  notify(source, taskId)
}

export function removeStashedDraft(
  source: string,
  taskId: string | null,
  id: string
): { entry: StashedDraftEntry; index: number } | null {
  const table = readTable(source)
  const slot = slotOf(taskId)
  const current = table[slot]
  if (!current?.length) return null
  const index = current.findIndex(item => item.id === id)
  if (index === -1) return null
  const entry = current[index]!
  const next = current.filter(item => item.id !== id)
  if (next.length) table[slot] = next
  else delete table[slot]
  persistTable(source, table)
  notify(source, taskId)
  return { entry, index }
}

export function clearStashedDrafts(source: string, taskId: string | null): StashedDraftEntry[] {
  const table = readTable(source)
  const slot = slotOf(taskId)
  const removed = table[slot] ?? []
  if (!removed.length) return []
  delete table[slot]
  persistTable(source, table)
  notify(source, taskId)
  return removed
}

export function subscribeDraftStash(
  source: string,
  taskId: string | null,
  listener: () => void
): () => void {
  const key = listenerKey(source, taskId)
  let set = listeners.get(key)
  if (!set) { set = new Set(); listeners.set(key, set) }
  set.add(listener)
  return () => {
    const active = listeners.get(key)
    if (!active) return
    active.delete(listener)
    if (!active.size) listeners.delete(key)
  }
}

export function useDraftStash(source: string, taskId: string | null): StashedDraftEntry[] {
  return useSyncExternalStore(
    callback => subscribeDraftStash(source, taskId, callback),
    () => listStashedDrafts(source, taskId),
    () => EMPTY_LIST
  )
}

/** Test-only helper to reset the in-memory table cache between cases. */
export function resetDraftStashCacheForTests(): void {
  cache.clear()
}
