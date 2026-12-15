import type { RootRun } from '../../../../../shared/root-run'
import type { ChatMessage, ChatAttachment } from '../../../core/engine/useChat'
import type { ControllerAttachment } from '../../../core/engine/collaboration-contract'
import { buildMentionMessage, type Mention } from './mention-context'

/** An unresolved capability probe is not a refusal. Submit performs its own
 * authoritative check before posting, so an early Enter must not disappear. */
export function rootFollowupCanSubmit(active: boolean, capability: boolean | undefined): boolean {
  return active && capability !== false
}

/** The composer may only target the run independently bound to this session. */
export function rootFollowupRun(messages: readonly Pick<ChatMessage, 'run' | 'runId'>[], sessionId: string | null, runId: string | undefined): RootRun | undefined {
  if (!sessionId || !runId) return undefined
  let latest: RootRun | undefined
  for (const message of messages) {
    const run = message.run
    if (!run || run.sessionId !== sessionId || run.runId !== runId || (message.runId && message.runId !== runId)) continue
    if (!latest || run.version > latest.version) latest = run
  }
  return latest
}

/** Attachments travel as reference metadata only; older engines reject them
 * outright, so they must be deferred instead of silently dropped. */
function attachmentLimitation(attachments: readonly ChatAttachment[], attachmentsSupported: boolean | undefined): string {
  if (!attachments.length) return ''
  if (attachmentsSupported === false) return '当前引擎版本不支持立即补充附件，请排到下一轮。'
  // The controller contract addresses attachments by workspace-relative path.
  // A remote upload token has no such path, so it cannot ride the immediate channel.
  return attachments.some(file => file.remoteUploadId) ? '远端附件请排到下一轮发送。' : ''
}

/** Only the fields the engine can re-resolve from its own workspace travel here. */
export function controllerFollowupAttachments(attachments: readonly ChatAttachment[]): ControllerAttachment[] {
  return attachments.map(file => ({
    name: file.path, type: file.type,
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {}),
    displayName: file.name,
    ...(file.size !== undefined ? { size: file.size } : {}),
    ...(file.sourceImage ? { sourceImage: { runId: file.sourceImage.runId, assetId: file.sourceImage.assetId } } : {}),
    ...(file.sourceAttachment ? { sourceAttachment: { messageId: file.sourceAttachment.messageId, attachmentId: file.sourceAttachment.attachmentId } } : {})
  }))
}

export function rootFollowupLimitation(mentions: readonly Mention[], attachments: readonly ChatAttachment[], resourceChanges = false, attachmentsSupported: boolean | undefined = true): string {
  const attachmentIssue = attachmentLimitation(attachments, attachmentsSupported)
  if (attachmentIssue) return attachmentIssue
  if (mentions.some(item => item.source === 'agent')) return '新增协作 Agent 请排到下一轮；当前任务可立即补充文字和文件引用。'
  if (resourceChanges) return '技能、MCP 和知识库的变更请排到下一轮，资源选择会随下一轮指令生效。'
  return ''
}

export function rootFollowupMessage(text: string, mentions: readonly Mention[], attachments: readonly ChatAttachment[], resourceChanges = false, attachmentsSupported: boolean | undefined = true): string {
  const limitation = rootFollowupLimitation(mentions, attachments, resourceChanges, attachmentsSupported)
  if (limitation) throw new Error(limitation)
  return buildMentionMessage(text, mentions)
}
