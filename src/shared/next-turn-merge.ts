import {
  DEFAULT_NEXT_TURN_QUEUE_LIMITS as limits,
  type NextTurnQueueEntry,
  type NextTurnQueueEnvelope,
  type NextTurnQueueScope,
  type QueueAttachmentReceipt
} from './next-turn-queue'
import { assertQueueEnvelope, assertQueueJsonValue } from './next-turn-queue-state'
import { mergeQueueAttachmentReferences } from './queue-attachment-references'

// Compare every routing option (including future fields), independent of object key order.
function configuration({ draft, attachments, submissionDigest, ...options }: NextTurnQueueEnvelope): string {
  options.resources = { ...options.resources, toolkits: options.resources.toolkits ?? { kind: 'inherit' } }
  return JSON.stringify(options, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
}

// Without receipts there is no scope on an entry. Only source mode and Work ownership
// participate in envelope validation in that case; this scope is never persisted.
function validationScope(first: NextTurnQueueEnvelope, receipts: QueueAttachmentReceipt[]): NextTurnQueueScope {
  if (receipts.length) return receipts[0].scope
  return {
    source: first.workspace.kind === 'remote-session'
      ? { mode: 'remote', endpoint: 'https://queue.invalid', accountId: null }
      : { mode: 'embedded', endpoint: '', accountId: null },
    owner: 'work', tenantId: 'merge', taskId: 'merge', namespace: { id: 'merge', generation: '1' }
  }
}

/** A failed merge leaves the original entries intact for individual dispatch. */
export function mergePendingEntries(entries: readonly NextTurnQueueEntry[]): NextTurnQueueEnvelope | null {
  if (entries.length < 2 || entries.length > limits.maxEntries) return null
  try {
    assertQueueJsonValue(entries, limits.maxStateBytes)
    if (entries.some(entry => entry.phase !== 'pending') || new Set(entries.map(entry => entry.id)).size !== entries.length) return null
    const first = entries[0].envelope
    const receipts = entries.flatMap(entry => entry.envelope.attachments)
    const scope = validationScope(first, receipts)
    const draft: NextTurnQueueEnvelope['draft'] = { text: '', revision: first.draft.revision, mentions: [] }
    let expected: string | undefined
    for (const [index, { envelope }] of entries.entries()) {
      assertQueueEnvelope(envelope, scope)
      if (envelope.recovery || envelope.directMedia || envelope.mediaTurnOverrides || envelope.imageEditBase ||
          (envelope.model.kind === 'explicit' && envelope.model.requiredModelKind === 'image')) return null
      const options = configuration(envelope)
      if (expected !== undefined && options !== expected) return null
      expected = options
      draft.text += `${index ? '\n\n' : ''}${index + 1}. `
      const offset = draft.text.length
      if (draft.mentions.length + envelope.draft.mentions.length > limits.maxMentions) return null
      for (const mention of envelope.draft.mentions) {
        // The shared remapper matches by path suffix. Don't let another entry's
        // snapshot capture a workspace chip, or guess between conflicting targets.
        if (mention.source === 'file' && mention.content === undefined) {
          const path = mention.path?.replace(/\\/g, '/')
          const matches = receipts.filter(file => path === file.path || path?.endsWith('/' + file.path))
          if (matches.length) {
            const target = matches[0]
            if (!matches.some(file => envelope.attachments.includes(file)) ||
                matches.some(file => file.path !== target.path || file.attachmentId !== target.attachmentId ||
                  (!file.attachmentId && file.receiptId !== target.receiptId)) ||
                (mention.attachmentId && mention.attachmentId !== target.attachmentId)) return null
          } else if (mention.attachmentId || mention.origin === 'attachment') return null
        }
        draft.mentions.push({ ...mention, textOffset: offset + mention.textOffset })
      }
      draft.text += envelope.draft.text
    }
    const merged = { ...first, ...mergeQueueAttachmentReferences(draft, receipts) }
    assertQueueEnvelope(merged, scope)
    return merged
  } catch {
    // Invalid chips, conflicting snapshots and capacity failures all require separate turns.
    return null
  }
}
