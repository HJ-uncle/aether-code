import { planStepId } from './task-plan'
import type { EngineHistoryRow } from './chat-history'

export interface PeerDeliveryOrigin {
  kind: 'peer'
  planStepId?: string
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
  if (row.role !== 'user' || typeof row.id !== 'string' || typeof row.content !== 'string') return undefined
  const prefix = '[对等 Agent 消息]\n'
  if (!row.content.startsWith(prefix)) return undefined
  const tagged = row.id.startsWith('peer:')
  // Old forks replaced every message ID with a UUID v4. Text alone is never
  // evidence: the copied delivery must independently identify this envelope.
  if (!tagged && !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(row.id)) return undefined
  const end = row.content.indexOf('\n\n', prefix.length)
  if (end < 0) return undefined
  try {
    const envelope = record(JSON.parse(row.content.slice(prefix.length, end)))
    const sender = envelope?.sender
    const invocation = envelope?.invocation
    if (!identity(sender) || !identity(envelope?.messageId)) return undefined
    const delivery = record(row.metadata?.collaborationDelivery)
    const step = planStepId(delivery?.planStepId) ?? planStepId(row.metadata?.planStepId) ?? planStepId(row.planStepId)
    const origin: PeerDeliveryOrigin = {
      ...(step ? { planStepId: step } : {}),
      kind: 'peer', participantId: sender,
      ...(identity(invocation) ? { senderInvocationRunId: invocation } : {}),
      body: row.content.slice(end + 2)
    }
    if (!delivery) return tagged && row.metadata?.collaborationDelivery === undefined ? origin : undefined
    if (delivery.version !== 1 || delivery.messageId !== envelope.messageId || !identity(delivery.rootRunId) ||
      !identity(delivery.recipientInvocationRunId) || !identity(invocation)) return undefined
    // The first receipt format had only these four fields, no participant IDs.
    // Never downgrade a partial modern receipt to that format.
    if (Object.keys(delivery).length === 4) return origin
    // Old copies remapped the outer run only. Validate both participants against
    // the original receipt before projecting the recipient into the copied run.
    const rootRunId = row.metadata?.rootRunId
    if (!sender.startsWith('child:') || !identity(rootRunId) || (tagged && delivery.rootRunId !== rootRunId) ||
      delivery.source !== 'peer-agent' || delivery.kind !== 'peer_message' ||
      delivery.senderParticipantId !== sender || delivery.senderInvocationRunId !== invocation ||
      delivery.recipientParticipantId !== `root:${delivery.rootRunId}`) return undefined
    return { ...origin, recipientParticipantId: `root:${rootRunId}` }
  } catch {
    return undefined
  }
}
