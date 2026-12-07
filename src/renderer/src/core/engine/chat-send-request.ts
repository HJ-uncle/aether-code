import type { SendOptions } from './useChat'
import { clientCapabilities } from '../workbench/capabilities'
import { getEngineSource } from './source'

export async function attachmentSha256(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export class ChatRequestRejectedError extends Error {
  readonly requestRejected = true
  constructor(message: string) { super(message); this.name = 'ChatRequestRejectedError' }
}

/** Keep request serialization on the same boundary for direct and queued turns. */
export async function dispatchChatRequest(
  transport: (body: Record<string, unknown>) => Promise<void>,
  text: string,
  options: SendOptions,
  remote: boolean
): Promise<void> {
  const attachments = options.attachments ?? []
  const serializedAttachments = attachments.map(file => ({
    ...(remote && file.remoteUploadId ? { remoteUploadId: file.remoteUploadId } : { name: file.path, type: file.type }),
    displayName: file.name, size: file.size,
    ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
    ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {}),
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {})
  }))
  await transport({
    message: text,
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
  })
}
