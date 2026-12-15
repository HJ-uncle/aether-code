import type { EngineRequestInput } from '@shared/ipc'

export const CONTROLLER_MESSAGE_BYTES = 32768
export const CONTROLLER_OUTBOX_COUNT = 16
export const CONTROLLER_OUTBOX_BYTES = 393216
export const CONTROLLER_OUTBOX_KEY = 'aether.collaboration-controller-outbox.v1'
export const CONTROLLER_HISTORY_KEY = 'aether.collaboration-controller-results.v1'
export const CONTROLLER_HISTORY_COUNT = 64
export const CONTROLLER_HISTORY_BYTES = 2097152
/** Immediate follow-ups carry reference metadata only, never attachment bytes. */
export const CONTROLLER_ATTACHMENT_COUNT = 16
export const CONTROLLER_ATTACHMENT_BYTES = 16384

export interface ControllerScope { rootRunId: string; rootAttemptId: string; rootSessionId: string }
export interface ControllerParticipant {
  participantId: string; parentParticipantId?: string; kind: 'root' | 'child'
  sessionId: string; invocationRunId: string; admittedSeq: number; admittedAt: number
}
export type ControllerTarget = { rootRunId: string; rootSessionId: string } & (
  { kind?: 'child'; childSessionId: string; invocationRunId: string }
  | { kind: 'root'; invocationRunId?: string }
)
export type ControllerChildTarget = Extract<ControllerTarget, { kind?: 'child' }>
export interface ControllerContext { scope: ControllerScope; recipient: ControllerParticipant }
export type ControllerDelivery = { state: 'pending' }
  | { state: 'integrated'; historyMessageId: string; integratedAt: number }
  | { state: 'suppressed'; historyMessageId: string; integratedAt?: number; reason?: string }
export interface ControllerReceipt {
  messageId: string; rootRunId: string; rootAttemptId: string; senderParticipantId: string; senderInvocationRunId: string
  recipientParticipantId: string; requestKey: string; payloadHash: string; payloadBytes: number
  acceptedSeq: number; acceptedAt: number; state: 'queued' | 'rejected' | 'interrupted'; reason?: string
  /** Peer receipt pages may omit this; controller mutation/read receipts require it. */
  delivery?: ControllerDelivery
}
export interface ControllerPending extends ControllerScope {
  version: 1; expectedEngine: NonNullable<EngineRequestInput['expectedEngine']>; storageIdentity: string
  targetKind?: 'root' | 'child'; childSessionId?: string; recipientParticipantId: string; recipientInvocationRunId: string
  requestKey: string; message: string; payloadBytes: number; createdAt: number
  /** Records written before attachment support stay valid without this field. */
  attachments?: ControllerAttachment[]
}
export type ControllerSavedRecord = ControllerPending & { draftDismissed?: boolean } & (
  { kind: 'accepted'; receipt: ControllerReceipt }
  | { kind: 'refused'; rejection: { code: number; message: string; recordedAt: number } }
)

export function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
export function utf8Bytes(value: string): number { return new TextEncoder().encode(value).byteLength }
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && utf8Bytes(value) <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
}
function integer(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0 }
function scope(value: unknown): value is ControllerScope {
  return record(value) && identifier(value.rootRunId) && identifier(value.rootAttemptId) && identifier(value.rootSessionId)
}
export function validateControllerTarget(value: ControllerTarget): void {
  if (![value.rootRunId, value.rootSessionId].every(identifier)
    || (value.kind === 'root' ? value.invocationRunId !== undefined && !identifier(value.invocationRunId)
      : (value.kind !== undefined && value.kind !== 'child') || !identifier(value.childSessionId) || !identifier(value.invocationRunId)))
    throw new Error('协作代理标识无效，请刷新代理状态')
}
export interface ControllerAttachment {
  name: string; type: string; attachmentId?: string; referenceLabel?: string; displayName?: string; size?: number
  sourceImage?: { runId: string; assetId: string }; sourceAttachment?: { messageId: string; attachmentId: string }
}
function attachmentText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && utf8Bytes(value) <= limit
}
/** Fixed key order keeps the hashed payload identical across windows and restarts. */
export function canonicalizeControllerAttachments(attachments: readonly ControllerAttachment[]): ControllerAttachment[] {
  if (attachments.length > CONTROLLER_ATTACHMENT_COUNT) throw new Error('一条补充要求最多带 16 个附件')
  return attachments.map(file => {
    if (!attachmentText(file.name, 4096) || !attachmentText(file.type, 256)) throw new Error('补充附件缺少有效的名称或类型')
    const result: ControllerAttachment = { name: file.name, type: file.type }
    if (file.attachmentId !== undefined) {
      if (!attachmentText(file.attachmentId, 256)) throw new Error('补充附件标识无效')
      result.attachmentId = file.attachmentId
    }
    if (file.referenceLabel !== undefined) {
      if (!attachmentText(file.referenceLabel, 256)) throw new Error('补充附件引用标签无效')
      result.referenceLabel = file.referenceLabel
    }
    if (file.displayName !== undefined) {
      if (!attachmentText(file.displayName, 1024)) throw new Error('补充附件显示名称无效')
      result.displayName = file.displayName
    }
    if (file.size !== undefined) {
      if (!integer(file.size)) throw new Error('补充附件大小无效')
      result.size = file.size
    }
    if (file.sourceImage !== undefined) {
      if (!record(file.sourceImage) || !attachmentText(file.sourceImage.runId, 512) || !attachmentText(file.sourceImage.assetId, 512)) throw new Error('补充附件来源标记无效')
      result.sourceImage = { runId: file.sourceImage.runId, assetId: file.sourceImage.assetId }
    }
    if (file.sourceAttachment !== undefined) {
      if (!record(file.sourceAttachment) || !attachmentText(file.sourceAttachment.messageId, 512) || !attachmentText(file.sourceAttachment.attachmentId, 4096)) throw new Error('补充附件来源标记无效')
      result.sourceAttachment = { messageId: file.sourceAttachment.messageId, attachmentId: file.sourceAttachment.attachmentId }
    }
    return result
  })
}
/** Bytes and hash preimage derive from one canonical form, so a retry can
 * prove it resent the exact same text and attachments. */
export function controllerPayload(message: string, attachments?: readonly ControllerAttachment[]): {
  message: string; attachments?: ControllerAttachment[]; bytes: number; hashInput: string
} {
  const canonical = attachments?.length ? canonicalizeControllerAttachments(attachments) : undefined
  if (!canonical) return { message, bytes: utf8Bytes(message), hashInput: message }
  const json = JSON.stringify(canonical)
  if (utf8Bytes(json) > CONTROLLER_ATTACHMENT_BYTES) throw new Error('补充附件信息过大，请减少附件数量')
  const hashInput = JSON.stringify({ message, attachments: canonical }); return { message, attachments: canonical, bytes: utf8Bytes(hashInput), hashInput }
}
export function validateControllerMessage(value: string, attachments: readonly ControllerAttachment[] = []): void {
  if (!attachments.length) {
    if (!value.trim() || utf8Bytes(value) > CONTROLLER_MESSAGE_BYTES) throw new Error('补充要求不能为空，且不能超过 32 KB')
    return
  }
  if (utf8Bytes(value) > CONTROLLER_MESSAGE_BYTES) throw new Error('补充要求不能超过 32 KB')
  controllerPayload(value, attachments)
}
export interface ControllerCapabilities { supported: boolean; attachmentsSupported: boolean }
function controllerAttachmentCapability(value: Record<string, unknown>): boolean {
  const flag = value.rootUserControllerAttachments
  if (flag === undefined) return false
  if (typeof flag !== 'boolean') throw new Error('协作能力响应无效')
  return flag
}
export function parseControllerCapabilities(value: unknown, kind: 'child' | 'root' = 'child'): ControllerCapabilities {
  if (!record(value)) throw new Error('协作能力响应无效')
  const attachmentsSupported = controllerAttachmentCapability(value)
  const capability = kind === 'root' ? value.rootUserControllerMutation : value.userControllerMutation
  // Older engines expose child capability only. They must not implicitly opt
  // the main composer into root delivery.
  if (kind === 'root' && capability === undefined) return { supported: false, attachmentsSupported }
  if (typeof capability !== 'boolean') throw new Error('协作能力响应无效')
  return { supported: capability, attachmentsSupported }
}
export function parseControllerCapability(value: unknown, kind: 'child' | 'root' = 'child'): boolean {
  return parseControllerCapabilities(value, kind).supported
}
function participant(value: unknown): value is ControllerParticipant {
  return record(value) && identifier(value.participantId) && (value.parentParticipantId === undefined || identifier(value.parentParticipantId))
    && (value.kind === 'root' || value.kind === 'child') && identifier(value.sessionId) && identifier(value.invocationRunId)
    && integer(value.admittedSeq) && integer(value.admittedAt)
}
/** The exact owner lookup is authoritative even when the participant list is paginated. */
export function parseControllerContext(value: unknown, target: ControllerTarget): ControllerContext {
  validateControllerTarget(target)
  if (record(value) && value.outcome === 'closed') throw new Error(target.kind === 'root'
    ? '本轮已停止接收补充，原文已保留。请刷新状态后安排下一轮。'
    : '此代理正在结束本轮，补充尚未接纳，原文已保留。请刷新状态后继续安排下一步。')
  if (!record(value) || value.outcome !== 'ready' || !scope(value.scope) || !record(value.participants)
    || !Array.isArray(value.participants.entries) || value.participants.entries.length > 64
    || !value.participants.entries.every(participant) || !integer(value.participants.revision)
    || typeof value.participants.hasMore !== 'boolean'
    || (value.participants.nextCursor !== undefined && (typeof value.participants.nextCursor !== 'string' || value.participants.nextCursor.length > 8192))
    || !participant(value.recipient)) throw new Error('协作上下文响应无效，请刷新代理状态')
  const result = { scope: value.scope, recipient: value.recipient }
  const recipientMatches = target.kind === 'root'
    ? result.recipient.kind === 'root' && result.recipient.sessionId === target.rootSessionId
      && (target.invocationRunId === undefined || result.recipient.invocationRunId === target.invocationRunId)
    : result.recipient.kind === 'child' && result.recipient.participantId === `child:${target.childSessionId}`
      && result.recipient.sessionId === target.childSessionId && result.recipient.invocationRunId === target.invocationRunId
  if (result.scope.rootRunId !== target.rootRunId || result.scope.rootSessionId !== target.rootSessionId || !recipientMatches)
    throw new Error(`${target.kind === 'root' ? '主任务' : '子代理'}已切换工作轮次，请刷新后重新确认补充要求`)
  return result
}
/** Public receipt reads contain immutable acceptance evidence, never message bodies. */
function parseControllerDelivery(value: unknown): ControllerDelivery {
  if (!record(value)) throw new Error('补充要求的投递回执无效')
  if (value.state === 'pending' && value.historyMessageId === undefined && value.integratedAt === undefined && value.reason === undefined) return { state: 'pending' }
  if (!identifier(value.historyMessageId) || (value.integratedAt !== undefined && !integer(value.integratedAt))
    || (value.reason !== undefined && (typeof value.reason !== 'string' || utf8Bytes(value.reason) > 4096))) throw new Error('补充要求的投递回执无效')
  if (value.state === 'integrated' && integer(value.integratedAt)) return { state: 'integrated', historyMessageId: value.historyMessageId, integratedAt: value.integratedAt }
  if (value.state === 'suppressed') return { state: 'suppressed', historyMessageId: value.historyMessageId,
    ...(integer(value.integratedAt) ? { integratedAt: value.integratedAt } : {}), ...(typeof value.reason === 'string' ? { reason: value.reason } : {}) }
  throw new Error('补充要求的投递回执无效')
}
export function parseControllerReceiptEvidence(value: unknown): ControllerReceipt {
  if (!record(value) || !identifier(value.messageId) || !identifier(value.rootRunId) || !identifier(value.rootAttemptId) || !identifier(value.senderParticipantId)
    || !identifier(value.senderInvocationRunId) || !identifier(value.recipientParticipantId) || !identifier(value.requestKey)
    || typeof value.payloadHash !== 'string' || !/^[a-f0-9]{64}$/i.test(value.payloadHash)
    || !integer(value.payloadBytes) || !integer(value.acceptedSeq) || !integer(value.acceptedAt)
    || typeof value.state !== 'string' || !['queued', 'rejected', 'interrupted'].includes(value.state)
    || (value.reason !== undefined && (typeof value.reason !== 'string' || utf8Bytes(value.reason) > 4096)))
    throw new Error('排队回执无效，已拒绝显示，请核对原记录')
  // Do not retain unknown body/detail fields from a nominally scalar receipt page.
  return { messageId: value.messageId, rootRunId: value.rootRunId, rootAttemptId: value.rootAttemptId,
    senderParticipantId: value.senderParticipantId, senderInvocationRunId: value.senderInvocationRunId,
    recipientParticipantId: value.recipientParticipantId, requestKey: value.requestKey, payloadHash: value.payloadHash,
    payloadBytes: value.payloadBytes, acceptedSeq: value.acceptedSeq, acceptedAt: value.acceptedAt,
    state: value.state as ControllerReceipt['state'], ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(value.delivery !== undefined ? { delivery: parseControllerDelivery(value.delivery) } : {}) }
}
export function parseControllerReceipt(value: unknown, pending: ControllerPending): ControllerReceipt {
  const receipt = parseControllerReceiptEvidence(value)
  if (!receipt.delivery) throw new Error('补充要求的回执缺少投递状态，请核对原请求')
  if (receipt.rootRunId !== pending.rootRunId || receipt.rootAttemptId !== pending.rootAttemptId
    || receipt.recipientParticipantId !== pending.recipientParticipantId || receipt.requestKey !== pending.requestKey
    || receipt.payloadBytes !== pending.payloadBytes)
    throw new Error('排队回执与原请求不符，已保留原要求，请核对结果')
  return receipt
}

export function controllerConnectionIdentity(value: NonNullable<EngineRequestInput['expectedEngine']>): string {
  return JSON.stringify([value.mode, value.baseUrl.replace(/\/+$/, ''), value.instanceId ?? null, value.accountId ?? null])
}
export function controllerStorageIdentity(value: NonNullable<EngineRequestInput['expectedEngine']>): string {
  return JSON.stringify([value.mode, value.mode === 'embedded' ? '' : value.baseUrl.replace(/\/+$/, ''), value.accountId ?? null])
}
export function parseControllerPending(value: unknown): ControllerPending {
  const broken = new Error('待核对记录损坏；为避免重复发送，暂时不能提交新的补充要求')
  if (!record(value) || value.version !== 1 || !scope(value) || !record(value.expectedEngine)
    || (value.expectedEngine.mode !== 'embedded' && value.expectedEngine.mode !== 'remote')
    || typeof value.expectedEngine.baseUrl !== 'string' || value.expectedEngine.baseUrl.length > 4096
    || (value.expectedEngine.instanceId !== undefined && !identifier(value.expectedEngine.instanceId))
    || (value.expectedEngine.accountId !== undefined && value.expectedEngine.accountId !== null && !identifier(value.expectedEngine.accountId))
    || (value.targetKind === 'root' ? value.childSessionId !== undefined
      : (value.targetKind !== undefined && value.targetKind !== 'child') || !identifier(value.childSessionId) || value.recipientParticipantId !== `child:${value.childSessionId}`)
    || !identifier(value.recipientParticipantId) || !identifier(value.recipientInvocationRunId) || !identifier(value.requestKey)
    || typeof value.message !== 'string' || !integer(value.payloadBytes) || !integer(value.createdAt)
    || !value.expectedEngine.instanceId) throw broken
  let payload: ReturnType<typeof controllerPayload>
  try {
    if (value.attachments !== undefined && !Array.isArray(value.attachments)) throw broken
    payload = controllerPayload(value.message, value.attachments as ControllerAttachment[] | undefined)
  } catch { throw broken }
  if (utf8Bytes(value.message) > CONTROLLER_MESSAGE_BYTES || (!payload.attachments && !value.message.trim()) || value.payloadBytes !== payload.bytes) throw broken
  const pending: ControllerPending = { ...(value as unknown as ControllerPending), ...(payload.attachments ? { attachments: payload.attachments } : {}) }
  if (!payload.attachments) delete pending.attachments
  if (pending.storageIdentity !== controllerStorageIdentity(pending.expectedEngine)) throw new Error('待核对记录所属连接无效')
  return pending
}
export function parseControllerOutbox(raw: string | null): ControllerPending[] {
  if (raw === null) return []
  if (utf8Bytes(raw) > CONTROLLER_OUTBOX_BYTES) throw new Error('待核对记录已超出本地容量，请先处理已有记录')
  const value: unknown = JSON.parse(raw)
  if (!Array.isArray(value) || value.length > CONTROLLER_OUTBOX_COUNT) throw new Error('待核对记录格式或数量无效')
  const result = value.map(parseControllerPending)
  if (new Set(result.map(item => item.requestKey)).size !== result.length) throw new Error('待核对记录存在重复标识')
  return result
}
export function appendControllerPending(records: ControllerPending[], pending: ControllerPending): ControllerPending[] {
  parseControllerPending(pending)
  const existing = records.find(item => item.requestKey === pending.requestKey)
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(pending)) throw new Error('不能修改已冻结的补充要求')
    return records
  }
  const next = [...records, pending]
  parseControllerOutbox(JSON.stringify(next))
  return next
}

/** Known results keep their original text and scope separately from ambiguous
 * sends. A queued ACK is not evidence that the child has consumed the message. */
export function parseControllerHistory(raw: string | null): ControllerSavedRecord[] {
  if (raw === null) return []
  if (utf8Bytes(raw) > CONTROLLER_HISTORY_BYTES) throw new Error('补充要求记录已超出本地容量，请先手动清理已有记录')
  const value: unknown = JSON.parse(raw)
  if (!Array.isArray(value) || value.length > CONTROLLER_HISTORY_COUNT) throw new Error('补充要求记录格式或数量无效，请先手动清理已有记录')
  const records = value.map((item: unknown): ControllerSavedRecord => {
    const pending = parseControllerPending(item)
    if (!record(item) || (item.draftDismissed !== undefined && typeof item.draftDismissed !== 'boolean')) throw new Error('补充要求记录无效')
    if (item.kind === 'accepted') return { ...pending, kind: 'accepted', receipt: parseControllerReceipt(item.receipt, pending) }
    if (item.kind === 'refused' && record(item.rejection) && typeof item.rejection.code === 'number'
      && [400, 403, 404, 409, 413, 429].includes(item.rejection.code) && typeof item.rejection.message === 'string'
      && utf8Bytes(item.rejection.message) <= 4096 && integer(item.rejection.recordedAt))
      return { ...pending, kind: 'refused', rejection: { code: item.rejection.code, message: item.rejection.message, recordedAt: item.rejection.recordedAt } }
    throw new Error('补充要求记录的结果无效')
  })
  if (new Set(records.map(item => item.requestKey)).size !== records.length) throw new Error('补充要求记录存在重复标识')
  return records
}

export function sameControllerPending(a: ControllerPending, b: ControllerPending): boolean {
  return controllerConnectionIdentity(a.expectedEngine) === controllerConnectionIdentity(b.expectedEngine)
    && (a.targetKind ?? 'child') === (b.targetKind ?? 'child')
    && (['version', 'storageIdentity', 'rootRunId', 'rootAttemptId', 'rootSessionId', 'childSessionId', 'recipientParticipantId',
      'recipientInvocationRunId', 'requestKey', 'message', 'payloadBytes', 'createdAt'] as const).every(key => a[key] === b[key])
    && JSON.stringify(a.attachments ?? null) === JSON.stringify(b.attachments ?? null)
}
/** A late queued response must never roll back a terminal result learned by a
 * different window. The accepted identity itself cannot change under one key. */
export function mergeControllerSaved(previous: ControllerSavedRecord, next: ControllerSavedRecord): ControllerSavedRecord {
  if (!sameControllerPending(previous, next) || previous.kind !== next.kind) throw new Error('原补充要求的结果身份已变化，请保留记录核对')
  if (previous.kind === 'refused' || next.kind === 'refused') {
    if (JSON.stringify(previous) !== JSON.stringify(next)) throw new Error('原拒绝记录已变化，请保留记录核对')
    return previous
  }
  const a = previous.receipt, b = next.receipt
  if ((['messageId', 'rootRunId', 'rootAttemptId', 'senderParticipantId', 'senderInvocationRunId', 'recipientParticipantId',
    'requestKey', 'payloadHash', 'payloadBytes', 'acceptedSeq', 'acceptedAt'] as const).some(key => a[key] !== b[key]))
    throw new Error('原排队回执的身份已变化，请保留记录核对')
  let delivery = b.delivery
  if (a.delivery && a.delivery.state !== 'pending') {
    if (!b.delivery || b.delivery.state === 'pending') delivery = a.delivery
    else {
      if (a.delivery.historyMessageId !== b.delivery.historyMessageId
        || a.delivery.integratedAt !== undefined && b.delivery.integratedAt !== undefined && a.delivery.integratedAt !== b.delivery.integratedAt)
        throw new Error('补充要求的投递证据不一致，请保留记录核对')
      if (a.delivery.state === 'suppressed' && b.delivery.state === 'integrated') delivery = a.delivery
      else if (a.delivery.state === b.delivery.state && JSON.stringify(a.delivery) !== JSON.stringify(b.delivery))
        throw new Error('补充要求的投递证据不一致，请保留记录核对')
    }
  }
  let merged = { ...next, receipt: { ...b, delivery } }
  if (a.state !== 'queued') {
    if (b.state !== 'queued' && (a.state !== b.state || a.reason !== b.reason)) throw new Error('原补充要求出现不一致的结束结果，请保留记录核对')
    merged = { ...previous, receipt: { ...a, delivery } }
  }
  return previous.draftDismissed ? { ...merged, draftDismissed: true } : merged
}
export function controllerNeedsDeliveryRefresh(record: ControllerSavedRecord): boolean {
  return record.kind === 'accepted' && record.receipt.state === 'queued' && record.receipt.delivery?.state === 'pending'
}
export function isControllerDraft(record: ControllerSavedRecord): boolean { return !record.draftDismissed && (record.kind === 'refused' || record.receipt.state !== 'queued' || record.receipt.delivery?.state === 'suppressed') }
export function controllerSavedStatus(record: ControllerSavedRecord): string {
  if (record.kind === 'refused') return '未被接纳，原文保留'
  if (record.receipt.delivery?.state === 'integrated') return '已加入上下文'
  if (record.receipt.delivery?.state === 'suppressed') return record.receipt.delivery.integratedAt !== undefined
    ? record.receipt.delivery.reason === 'history_compacted' ? '原文已压缩为摘要' : '已从上下文移除'
    : '未读取，原文保留'
  if (record.receipt.state === 'queued') return '待加入上下文'
  if (record.receipt.state === 'interrupted') return record.receipt.reason === 'target_invocation_finished_before_consumption'
    ? '未读取，原文保留' : '已中断，原文保留'
  return '未被接受，原文保留'
}
