import type { ChatAttachment, SendOptions } from './useChat'
import { readMediaTurnOverrides } from '@shared/media-turn-overrides-contract'
import { directMediaForChat } from '@shared/direct-media-contract'
import { withOriginalDeliveryGuidance } from '@shared/delivery-fallback-contract'
import { getEngineSource } from './source'
import { requireDirectMedia } from './model-settings-request'
import { clientCapabilities } from '../workbench/capabilities'

export async function attachmentSha256(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export class ChatRequestRejectedError extends Error {
  readonly requestRejected = true
  constructor(message: string) { super(message); this.name = 'ChatRequestRejectedError' }
}

export function serializeChatAttachments(
  attachments: readonly ChatAttachment[],
  remote: boolean
): Array<Record<string, unknown>> {
  return attachments.map(file => ({
    ...(remote && file.remoteUploadId ? { remoteUploadId: file.remoteUploadId } : { name: file.path, type: file.type }),
    displayName: file.name, size: file.size,
    ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
    ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {}),
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {})
  }))
}

/** Keep request serialization on the same boundary for direct and queued turns. */
export async function dispatchChatRequest(
  transport: (body: Record<string, unknown>) => Promise<void>,
  text: string,
  options: SendOptions,
  remote: boolean
): Promise<void> {
  if (options.directMedia && options.mediaTurnOverrides !== undefined) throw new Error('直接媒体不能混用本轮媒体参数。')
  if (options.directMedia && (options.attachments?.length || options.agentId || options.collaborators?.length ||
    options.skills !== undefined || options.mcpServers !== undefined || options.knowledgeBases !== undefined ||
    options.toolkits !== undefined || options.thinkingMode !== undefined || options.subagentModel !== undefined ||
    options.utilityModel !== undefined || options.imageGenerationModelRef || options.videoGenerationModelRef ||
    options.audioTtsModelRef || options.audioTranscriptionModelRef || options.audioMusicModelRef ||
    options.imageEditBase !== undefined)) throw new Error('直接媒体不能混用委派、附件或对话工具。')
  const mediaTurnOverrides = readMediaTurnOverrides(options.mediaTurnOverrides, options)
  if (options.directMedia) await requireDirectMedia(getEngineSource())
  const attachments = options.attachments ?? []
  const serializedAttachments = serializeChatAttachments(attachments, remote)
  const body: Record<string, unknown> = options.directMedia ? {
    message: text,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.modelRef ? { modelRef: options.modelRef } : {}),
    directMedia: options.directMedia,
    ...(!remote && options.workspacePaths?.length ? { workspacePaths: options.workspacePaths } : {}),
    ...(options.workspaceRoot && options.workspaceBindingEpoch
      ? { workspaceRoot: options.workspaceRoot, workspaceBindingEpoch: options.workspaceBindingEpoch }
      : {}),
    ...(options.memoryScope !== undefined ? { memoryScope: options.memoryScope } : {}),
    clientCapabilities: clientCapabilities(getEngineSource(), options.sessionId, 'work')
  } : {
    message: options.requiredModelKind === 'image' ? text : withOriginalDeliveryGuidance(text),
    sessionId: options.sessionId || undefined,
    agentId: options.agentId || undefined,
    collaborators: options.collaborators,
    model: options.model || undefined,
    ...(options.modelRef ? { modelRef: options.modelRef } : {}),
    ...(options.requiredModelKind ? { requiredModelKind: options.requiredModelKind } : {}),
    ...(options.requiredImageHostModel ? { requiredImageHostModel: options.requiredImageHostModel } : {}),
    ...(options.imageGenerationModelRef && !options.requiredModelKind ? { imageGenerationModelRef: options.imageGenerationModelRef } : {}),
    ...(options.videoGenerationModelRef && !options.requiredModelKind ? { videoGenerationModelRef: options.videoGenerationModelRef } : {}),
    ...(options.audioTtsModelRef && !options.requiredModelKind ? { audioTtsModelRef: options.audioTtsModelRef } : {}),
    ...(options.audioTranscriptionModelRef && !options.requiredModelKind ? { audioTranscriptionModelRef: options.audioTranscriptionModelRef } : {}),
    ...(options.audioMusicModelRef && !options.requiredModelKind ? { audioMusicModelRef: options.audioMusicModelRef } : {}),
    ...(options.imageEditBase !== undefined ? { imageEditBase: options.imageEditBase } : {}),
    ...(options.directMedia ? { directMedia: options.directMedia } : {}),
    ...(mediaTurnOverrides ? { mediaTurnOverrides } : {}),
    knowledgeBases: options.knowledgeBases,
    skills: options.skills,
    mcpServers: options.mcpServers,
    toolkits: options.toolkits,
    workspacePaths: !remote && options.workspacePaths?.length ? options.workspacePaths : undefined,
    ...(options.workspaceRoot && options.workspaceBindingEpoch
      ? { workspaceRoot: options.workspaceRoot, workspaceBindingEpoch: options.workspaceBindingEpoch }
      : {}),
    thinkingMode: options.thinkingMode,
    subagentModel: options.subagentModel,
    utilityModel: options.utilityModel,
    memoryScope: options.memoryScope,
    clientCapabilities: clientCapabilities(getEngineSource(), options.sessionId, 'work'),
    attachments: serializedAttachments.length ? serializedAttachments : undefined
  }
  directMediaForChat(body)
  await transport(body)
}
