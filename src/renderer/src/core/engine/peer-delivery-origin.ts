import type { EngineHistoryRow } from './chat-history'

export interface PeerDeliveryOrigin {
  kind: 'peer'
  participantId: string
  recipientParticipantId?: string
  senderInvocationRunId?: string
  body: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}
function identity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 8192
}

/** A user-role transport row is not a human admission. Its authenticated
 * envelope supplies legacy provenance; newer rows also bind both participants. */
export function peerDeliveryOrigin(row: EngineHistoryRow): PeerDeliveryOrigin | undefined {
  if (row.role !== 'user' || typeof row.id !== 'string' || !row.id.startsWith('peer:') || typeof row.content !== 'string') return undefined
  const prefix = '[对等 Agent 消息]\n'
  if (!row.content.startsWith(prefix)) return undefined
  const end = row.content.indexOf('\n\n', prefix.length)
  if (end < 0) return undefined
  try {
    const envelope = record(JSON.parse(row.content.slice(prefix.length, end)))
    const sender = envelope?.sender
    const invocation = envelope?.invocation
    if (!identity(sender) || !identity(envelope?.messageId)) return undefined
    const origin: PeerDeliveryOrigin = {
      kind: 'peer', participantId: sender,
      ...(identity(invocation) ? { senderInvocationRunId: invocation } : {}),
      body: row.content.slice(end + 2)
    }
    const delivery = record(row.metadata?.collaborationDelivery)
    if (!delivery) return origin
    // A partial or contradictory structured receipt is not evidence; retain
    // the original transport body instead of assigning a false peer identity.
    const rootRunId = row.metadata?.rootRunId
    if (delivery.version !== 1 || delivery.source !== 'peer-agent' || delivery.kind !== 'peer_message' ||
      delivery.messageId !== envelope.messageId || delivery.rootRunId !== rootRunId ||
      !identity(rootRunId) || !identity(invocation) || !identity(delivery.recipientInvocationRunId) ||
      delivery.senderParticipantId !== sender || delivery.senderInvocationRunId !== invocation ||
      !identity(delivery.recipientParticipantId) || delivery.recipientParticipantId !== `root:${rootRunId}` ||
      !sender.startsWith('child:')) return undefined
    return { ...origin, recipientParticipantId: delivery.recipientParticipantId }
  } catch {
    return undefined
  }
}
