import { DIRECT_MEDIA_CAPABILITY, DIRECT_MEDIA_UNAVAILABLE, directMediaForChat } from '../../shared/direct-media-contract'
import { audioModelRole, type MediaModelConfig } from '../../shared/model-kind'

interface RequestTarget {
  baseUrl: string
  headers: Record<string, string>
  signal: AbortSignal
  assertCurrent: () => void
}

async function readData(target: RequestTarget, path: string): Promise<unknown> {
  const response = await fetch(`${target.baseUrl}/api/v1${path}`, {
    headers: { ...target.headers, Accept: 'application/json' }, redirect: 'error', signal: target.signal
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(DIRECT_MEDIA_UNAVAILABLE)
  }
  const envelope = await response.json() as { code?: number; data?: unknown } | null
  if (envelope?.code !== 200 && envelope?.code !== 0) throw new Error(DIRECT_MEDIA_UNAVAILABLE)
  return envelope.data
}

/** Direct generation must not silently become a chat turn when a capability or exact record disappears. */
export async function verifyChatDirectMedia(body: unknown, target: RequestTarget): Promise<unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('directMedia' in body)) return body
  const request = body as Record<string, unknown>
  const directMedia = directMediaForChat(request)
  if (!directMedia) return body
  target.assertCurrent()
  const bounded = { ...target, signal: AbortSignal.any([target.signal, AbortSignal.timeout(10_000)]) }
  const capabilities = await readData(bounded, '/model-gateways/capabilities') as Partial<Record<string, unknown>> | null
  if (capabilities?.[DIRECT_MEDIA_CAPABILITY] !== true) throw new Error(DIRECT_MEDIA_UNAVAILABLE)
  const data = await readData(bounded, '/models')
  const list = Array.isArray(data) ? data : data && typeof data === 'object' && 'models' in data ? data.models : undefined
  if (!Array.isArray(list)) throw new Error(DIRECT_MEDIA_UNAVAILABLE)
  const matches = list.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && item.id === directMedia.connectionId)
  const row = matches[0]
  if (matches.length !== 1 || row.isEnabled === false || row.credentialStatus === 'unavailable' ||
    typeof row.modelId !== 'string' || !row.modelId || typeof row.provider !== 'string' || !row.provider) throw new Error(DIRECT_MEDIA_UNAVAILABLE)
  const expectedModel = row.provider.startsWith('gateway:') ? row.modelId : directMedia.connectionId
  const expectedRef = row.provider.startsWith('gateway:') ? directMedia.connectionId : undefined
  const mediaConfig = row.mediaConfig && typeof row.mediaConfig === 'object' && !Array.isArray(row.mediaConfig) ? row.mediaConfig as MediaModelConfig : undefined
  const role = audioModelRole({ modelKind: 'audio', modelId: row.modelId, provider: row.provider, mediaConfig })
  const kindMatches = directMedia.slot === 'video' ? row.modelKind === 'video'
    : row.modelKind === 'audio' && role === (directMedia.slot === 'audioTts' ? 'tts' : 'music')
  if (!kindMatches || request.model !== expectedModel || request.modelRef !== expectedRef) {
    throw new Error('直接媒体模型连接与主模型不一致，请重新选择。')
  }
  // Parse the returned body too, including its exact wire model and stored default voice.
  directMediaForChat({ ...request, directMedia, expectedModel, expectedModelRef: expectedRef,
    mediaConfig: mediaConfig ? { ...('operation' in mediaConfig ? { operation: mediaConfig.operation } : {}), ...('voiceId' in mediaConfig ? { voiceId: mediaConfig.voiceId } : {}) } : undefined })
  bounded.signal.throwIfAborted()
  target.assertCurrent()
  return { ...request, directMedia }
}
