import type { ChatMessage } from '@renderer/core/engine/useChat'
import type { DisplayHistoryTurn } from '@renderer/core/engine/display-history'
import type { NavTurn } from './shared/MessageNavRail'
import { userMessageText } from './shared/mention-context'
import { isRootFollowupFor } from '@renderer/core/engine/root-followup-message'

export interface ConversationCatalogEntry<T extends SessionNavigationGroup = SessionNavigationGroup> {
  id: string
  userMessageId: string
  preview: string
  group?: T
}
function primaryUserMessage(messages: readonly ChatMessage[]): ChatMessage | undefined {
  return messages.find(message => message.role === 'user' && !message.collaborationOrigin && !message.rootFollowup) ??
    messages.find(message => message.role === 'user' && !message.collaborationOrigin)
}

/** The catalog is authoritative even before all bodies are merged into messages. */
export function sessionConversationCatalog<T extends SessionNavigationGroup>(groups: readonly T[], index?: readonly DisplayHistoryTurn[] | null): ConversationCatalogEntry<T>[] {
  const byUser = new Map(groups.flatMap(group => {
    const user = primaryUserMessage(group.messages)
    return user ? [[user.id, group] as const] : []
  }))
  const visibleIndex = sessionGroupedDisplayTurns(groups, index)
  const toEntry = (group: T): ConversationCatalogEntry<T> => {
    const user = primaryUserMessage(group.messages)
    const preview = group.messages.map(message => userMessageText(message.content).trim()).find(Boolean) ??
      group.messages.flatMap(message => message.attachments ?? [])[0]?.name ?? '附件消息'
    return { id: group.id, userMessageId: user?.id ?? '', preview, group }
  }
  if (!visibleIndex?.length) return groups.map(toEntry)

  const indexPos = new Map<string, number>()
  const indexPosByConversation = new Map<string, number>()
  for (let i = 0; i < visibleIndex.length; i++) {
    const turn = visibleIndex[i]
    indexPos.set(turn.userMessageId, i)
    if (turn.conversationId) {
      // Only use conversationId when it uniquely identifies one indexed turn.
      indexPosByConversation.set(
        turn.conversationId,
        indexPosByConversation.has(turn.conversationId) ? -1 : i
      )
    }
  }

  const nextIndexedPos: Array<number | undefined> = Array.from({ length: groups.length })
  let upcoming: number | undefined
  for (let i = groups.length - 1; i >= 0; i--) {
    const user = primaryUserMessage(groups[i].messages)
    const pos = user ? indexPos.get(user.id) : undefined
    if (pos !== undefined) upcoming = pos
    nextIndexedPos[i] = upcoming
  }

  const leading: ConversationCatalogEntry<T>[] = []
  const before: Array<ConversationCatalogEntry<T>[] | undefined> = []
  const after: Array<ConversationCatalogEntry<T>[] | undefined> = []
  const trailing: ConversationCatalogEntry<T>[] = []
  const push = (buckets: Array<ConversationCatalogEntry<T>[] | undefined>, pos: number, entry: ConversationCatalogEntry<T>): void => {
    const list = buckets[pos]
    if (list) list.push(entry)
    else buckets[pos] = [entry]
  }
  const uniqueConversationPos = (group: T): number | undefined => {
    let cid: string | undefined
    for (const message of group.messages) {
      if (!message.conversationId) continue
      if (cid !== undefined && cid !== message.conversationId) return undefined
      cid = message.conversationId
    }
    if (!cid) return undefined
    const pos = indexPosByConversation.get(cid)
    return pos !== undefined && pos >= 0 ? pos : undefined
  }

  let prevIndexedPos: number | undefined
  let seenUnindexedUser = false
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]
    const user = primaryUserMessage(group.messages)
    const indexed = user ? indexPos.get(user.id) : undefined
    if (indexed !== undefined) {
      prevIndexedPos = indexed
      seenUnindexedUser = false
      continue
    }
    const entry = toEntry(group)
    if (!user) {
      // Keep unhydrated/orphan segments near their owning or adjacent position
      // instead of appending them past later indexed turns (and below recommendations).
      const convPos = uniqueConversationPos(group)
      if (convPos !== undefined) {
        push(after, convPos, entry)
        continue
      }
      if (seenUnindexedUser) {
        trailing.push(entry)
        continue
      }
      if (prevIndexedPos !== undefined) {
        push(after, prevIndexedPos, entry)
        continue
      }
      const nextPos = nextIndexedPos[i]
      if (nextPos !== undefined) {
        push(before, nextPos, entry)
        continue
      }
      leading.push(entry)
      continue
    }
    seenUnindexedUser = true
    trailing.push(entry)
  }

  const result: ConversationCatalogEntry<T>[] = [...leading]
  for (let i = 0; i < visibleIndex.length; i++) {
    const turn = visibleIndex[i]
    const beforeItems = before[i]
    if (beforeItems) result.push(...beforeItems)
    result.push({
      id: `message:${turn.userMessageId}`,
      userMessageId: turn.userMessageId,
      preview: turn.preview,
      group: byUser.get(turn.userMessageId)
    })
    const afterItems = after[i]
    if (afterItems) result.push(...afterItems)
  }
  result.push(...trailing)
  return result
}

export interface ConversationLayoutEntry<T extends SessionNavigationGroup> {
  id: string
  entry: ConversationCatalogEntry<T>
  catalogIndex: number
  messages?: readonly ChatMessage[]
  loaded: boolean
  userMessageId: string
  gap?: boolean
  forwardUserMessageId?: string
}

/** The rail and multi-selection use the full catalog. A continuous unread span
 * has only one measured row, addressable from either neighboring segment. */
export function conversationLayout<T extends SessionNavigationGroup>(catalog: readonly ConversationCatalogEntry<T>[]): ConversationLayoutEntry<T>[] {
  const rows: ConversationLayoutEntry<T>[] = []
  for (let i = 0; i < catalog.length; i++) {
    const entry = catalog[i]
    if (entry.group) {
      rows.push({ id: entry.group.id, entry, catalogIndex: i, messages: entry.group.messages, loaded: true, userMessageId: entry.userMessageId })
      continue
    }
    const first = i
    while (i + 1 < catalog.length && !catalog[i + 1].group) i++
    const last = catalog[i]
    const olderEdge = first === 0 ? last : entry
    const newerEdge = first > 0 && i === catalog.length - 1 ? entry : last
    rows.push({ id: 'gap:' + JSON.stringify([entry.id, last.id]), catalogIndex: newerEdge === last ? i : first,
      entry: newerEdge, gap: true, loaded: false, userMessageId: newerEdge.userMessageId, forwardUserMessageId: olderEdge.userMessageId })
  }
  return rows
}

export function selectedConversationIds<T extends SessionNavigationGroup>(catalog: readonly ConversationCatalogEntry<T>[], all: boolean, changed: ReadonlySet<string>): Set<string> {
  return new Set(catalog.filter(entry => all ? !changed.has(entry.id) : changed.has(entry.id)).map(entry => entry.id))
}

export interface SessionNavigationGroup {
  id: string
  startIndex: number
  messages: readonly ChatMessage[]
}

/** Older engines may still index supplements or peer handoffs separately. Hide
 * only entries whose original human admission is actually loaded, never an orphan row. */
export function sessionGroupedDisplayTurns(groups: readonly SessionNavigationGroup[], index?: readonly DisplayHistoryTurn[] | null, loaded?: readonly string[]): readonly DisplayHistoryTurn[] | null | undefined {
  if (!index) return index
  const loadedIds = loaded && new Set(loaded)
  const attached = new Set(groups.flatMap(group => {
    const admission = primaryUserMessage(group.messages)
    if (!admission) return []
    return group.messages
      .filter(message =>
        (isRootFollowupFor(message, admission) || (message.role === 'user' && Boolean(message.collaborationOrigin))) &&
        (!loadedIds || loadedIds.has(message.id) || loadedIds.has(admission.id))
      )
      .map(message => message.id)
  }))
  const filtered = index.filter(turn => turn.origin !== 'peer' && !attached.has(turn.userMessageId))
  return filtered.length === index.length ? index : filtered
}

/** Use the same complete-turn identity as selection and export. */
export function sessionNavigationTurns(groups: readonly SessionNavigationGroup[], index?: readonly DisplayHistoryTurn[] | null, loadedTurnIds?: readonly string[]): NavTurn[] {
  const loaded = groups.flatMap(group => {
    const message = primaryUserMessage(group.messages)
    if (!message) return []
    const text = userMessageText(message.content).replace(/\s+/g, ' ').trim()
    return [{ id: group.id, message, preview: text.slice(0, 60) || message.attachments?.[0]?.name || '附件消息' }]
  })
  index = sessionGroupedDisplayTurns(groups, index, loadedTurnIds)
  if (!index) return loaded
  const byUser = new Map(loaded.map(turn => [turn.message.id, turn]))
  const indexed = new Set(index.map(turn => turn.userMessageId))
  return [...index.map(turn => byUser.get(turn.userMessageId) ?? {
    id: `message:${turn.userMessageId}`,
    preview: turn.preview,
    // This row is only an index entry; navigation loads the actual turn before
    // mounting it or copying its user prompt.
    message: { id: turn.userMessageId, role: 'user' as const, content: turn.preview,
      thinking: '', tools: [], items: [], status: 'done' as const,
      createdAt: turn.createdAt ?? 0, conversationId: turn.conversationId }
  }), ...loaded.filter(turn => !indexed.has(turn.message.id))]
}
