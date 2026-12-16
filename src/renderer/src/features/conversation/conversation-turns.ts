import type { ChatMessage } from '@renderer/core/engine/useChat'
import type { ChatFileContext } from './shared/chat-link'
import { isRootFollowupFor } from '@renderer/core/engine/root-followup-message'
import { sessionMessageTimeline, type SessionMessageSegment } from './message-timeline'
import type { DisplayHistoryTurn } from '@renderer/core/engine/display-history'

export interface SessionConversationGroup {
  id: string
  identity?: string
  messages: ChatMessage[]
  startIndex: number
  endIndex: number
  order: number
}

/** Supplements keep their physical rows, but belong to the original admission
 * for selection, navigation, usage and presentation. Unowned rows stay visible. */
export function sessionConversationGroups(messages: ChatMessage[], previous?: SessionConversationGroup[]): SessionConversationGroup[] {
  const groups: SessionConversationGroup[] = []
  let admission: ChatMessage | undefined
  for (const [index, message] of messages.entries()) {
    const peer = Boolean(message.collaborationOrigin)
    const identity = message.conversationId ? `conversation:${message.conversationId}`
      : message.runId ? `run:${message.runId}` : undefined
    const last = groups.at(-1)
    const assistantBelongsToPrevious = message.role === 'assistant' && Boolean(admission) &&
      (!identity || !last?.identity || identity === last.identity)
    const sameIdentity = message.role !== 'user' && Boolean(last && identity && last.identity === identity)
    const peerBelongsToPrevious = peer && Boolean(last && (identity && last.identity
      ? identity === last.identity : !identity && !last.identity))
    if (last && (peerBelongsToPrevious || sameIdentity || assistantBelongsToPrevious || isRootFollowupFor(message, admission))) {
      last.messages.push(message)
      last.endIndex = index + 1
      if (!last.identity && identity) last.identity = identity
      continue
    }
    admission = message.role === 'user' && !peer ? message : undefined
    const id = message.role === 'user' && !peer ? `message:${message.id}` : identity ? `turn:${identity}` : `message:${message.id}`
    groups.push({ id, identity, messages: [message], startIndex: index, endIndex: index + 1, order: groups.length + 1 })
  }
  if (!previous) return groups
  let unchanged = groups.length === previous.length
  for (const [index, group] of groups.entries()) {
    const prior = previous[index]
    if (prior && prior.id === group.id && prior.identity === group.identity &&
      prior.startIndex === group.startIndex && prior.endIndex === group.endIndex &&
      group.messages.every((message, i) => message === prior.messages[i])) groups[index] = prior
    else unchanged = false
  }
  return unchanged ? previous : groups
}

export interface SessionConversationEntry {
  key: string
  message: ChatMessage
  segments?: SessionMessageSegment[]
  processKey?: string
}

/** A snapshot row does not prove the archived body has been loaded. Legacy
 * history can also index supplements under the original conversation ID. */
export function sessionMissingDisplayTurns(index: readonly DisplayHistoryTurn[] | null | undefined, loaded: readonly string[]) {
  if (!index) return null
  const loadedIds = new Set(loaded)
  const users = new Set<string>(), conversations = new Set<string>()
  for (const turn of index) {
    if (loadedIds.has(turn.userMessageId)) continue
    users.add(turn.userMessageId)
    if (turn.conversationId) conversations.add(turn.conversationId)
  }
  return { users, conversations }
}

export function sessionConversationComplete(group: SessionConversationGroup, missing: ReturnType<typeof sessionMissingDisplayTurns>): boolean {
  if (!missing) return true
  const admission = group.messages.find(message => message.role === 'user' && !message.collaborationOrigin)
  return !(admission?.conversationId && missing.conversations.has(admission.conversationId)) &&
    !group.messages.some(message => message.role === 'user' && !message.collaborationOrigin && missing.users.has(message.id))
}

const entryCache = new WeakMap<SessionConversationGroup, { fileContext?: ChatFileContext; entries: SessionConversationEntry[] }>()

/** One process disclosure spans the same root's assistant segments. The final
 * segment still owns status, interactions and final results; raw rows are never
 * rewritten, so copying/exporting a turn retains all original user input. */
export function sessionConversationEntries(group: SessionConversationGroup, fileContext?: ChatFileContext): SessionConversationEntry[] {
  const cached = entryCache.get(group)
  if (cached && cached.fileContext === fileContext) return cached.entries
  const entries = buildConversationEntries(group, fileContext)
  entryCache.set(group, { fileContext, entries })
  return entries
}

function buildConversationEntries(group: SessionConversationGroup, fileContext?: ChatFileContext): SessionConversationEntry[] {
  const admission = group.messages.find(message => message.role === 'user' && !message.collaborationOrigin)
  const lastAssistant = group.messages.findLast(message => message.role === 'assistant')
  const hasFollowups = group.messages.some(message => isRootFollowupFor(message, admission))
  const hasAssistantSegments = group.messages.filter(message => message.role === 'assistant').length > 1
  // Assistant IDs are renamed when a supplement splits the live stream. The
  // preceding immutable user row keeps disclosure state stable across that split.
  let precedingUser = admission?.id ?? group.id, ordinal = 0
  const timelines = new Map<ChatMessage, SessionMessageSegment[]>()
  for (const message of group.messages) {
    if (message.role === 'user' && !message.collaborationOrigin) { precedingUser = message.id; ordinal = 0 }
    if (message.role !== 'assistant') continue
    const prefix = `${precedingUser}:assistant:${ordinal++}`
    timelines.set(message, sessionMessageTimeline(message, fileContext).map(segment => ({ ...segment, key: `${prefix}:${segment.key}` })))
  }
  // History can split ordinary tool iterations into assistant rows even without
  // a supplement. Their progress and tools need one timeline to distinguish the
  // final reply. Partial archives already require matching turn identities to
  // form a group, so they can share that timeline without inventing a user row.
  if (!lastAssistant || !hasFollowups && !hasAssistantSegments) return group.messages.filter(message => !message.collaborationOrigin).map(message => ({
    key: message === lastAssistant ? `${group.id}:assistant` : message.id,
    message, segments: timelines.get(message), ...(message === lastAssistant ? { processKey: group.id } : {})
  }))
  const segments: SessionMessageSegment[] = []
  for (const message of group.messages) {
    if (message.role === 'assistant') {
      segments.push(...timelines.get(message)!)
    } else if (!message.collaborationOrigin && isRootFollowupFor(message, admission)) {
      segments.push({ kind: 'followup', key: message.id, message })
    }
  }
  return [
    ...(admission ? [{ key: admission.id, message: admission }] : []),
    { key: `${group.id}:assistant`, message: lastAssistant, segments, processKey: group.id }
  ]
}
