import { MEDIA_TURN_CAPABILITY, MEDIA_TURN_CONNECTION_CHANGED, MEDIA_TURN_SLOTS, MEDIA_TURN_UNAVAILABLE, mediaTurnOverridesForChat } from '../../shared/media-turn-overrides-contract'
import { audioModelRole, type ImageEngineFeature, type MediaModelConfig } from '../../shared/model-kind'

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
    throw new Error(MEDIA_TURN_UNAVAILABLE)
  }
  const envelope = await response.json() as { code?: number; data?: unknown } | null
  if (envelope?.code !== 200 && envelope?.code !== 0) throw new Error(MEDIA_TURN_UNAVAILABLE)
  return envelope.data
}

const delegatedFeatures = {
  video: 'delegatedVideoGeneration', audioTts: 'delegatedAudioGeneration', audioMusic: 'delegatedAudioMusicGeneration'
} satisfies Record<string, ImageEngineFeature>

export async function verifyChatMediaTurnOverrides(body: unknown, target: RequestTarget): Promise<unknown> {
  if (!body || typeof body !== 'object' || !('mediaTurnOverrides' in body)) return body
  const request = body as Record<string, unknown>
  const overrides = mediaTurnOverridesForChat(request)
  if (!overrides) return body
  target.assertCurrent()
  const bounded = { ...target, signal: AbortSignal.any([target.signal, AbortSignal.timeout(10_000)]) }
  const capabilities = await readData(bounded, '/model-gateways/capabilities') as Partial<Record<string, unknown>> | null
  if (capabilities?.[MEDIA_TURN_CAPABILITY] !== true) throw new Error(MEDIA_TURN_UNAVAILABLE)
  for (const slot of ['video', 'audioTts', 'audioMusic'] as const) {
    if (overrides[slot] && capabilities[delegatedFeatures[slot]] !== true) throw new Error(MEDIA_TURN_UNAVAILABLE)
  }
  if (overrides.image && (capabilities.standaloneImageGeneration !== true ||
    request.requiredImageHostModel !== undefined && capabilities.responsesImageGeneration !== true)) throw new Error(MEDIA_TURN_UNAVAILABLE)

  const data = await readData(bounded, '/models')
  const list = Array.isArray(data) ? data : data && typeof data === 'object' && 'models' in data ? data.models : undefined
  if (!Array.isArray(list)) throw new Error(MEDIA_TURN_UNAVAILABLE)
  for (const slot of MEDIA_TURN_SLOTS) {
    const params = overrides[slot]
    if (!params) continue
    const matches = list.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && item.id === params.connectionId)
    const row = matches[0]
    if (matches.length !== 1 || row.isEnabled === false || row.credentialStatus === 'unavailable' ||
      typeof row.modelId !== 'string' || !row.modelId || typeof row.provider !== 'string' || !row.provider) throw new Error(MEDIA_TURN_CONNECTION_CHANGED)
    if (slot === 'image') {
      const expectedModel = row.provider.startsWith('gateway:') ? row.modelId : params.connectionId
      const expectedRef = row.provider.startsWith('gateway:') ? params.connectionId : undefined
      if (row.modelKind !== 'image' || request.modelRef !== expectedRef || request.model !== expectedModel ||
        (row.imageHostModel ?? undefined) !== request.requiredImageHostModel) throw new Error(MEDIA_TURN_CONNECTION_CHANGED)
    } else if (slot === 'video' ? row.modelKind !== 'video' : row.modelKind !== 'audio' ||
      audioModelRole({ modelKind: 'audio', modelId: row.modelId, provider: row.provider, mediaConfig: row.mediaConfig as MediaModelConfig | null }) !==
        (slot === 'audioTts' ? 'tts' : 'music')) throw new Error(MEDIA_TURN_CONNECTION_CHANGED)
  }
  bounded.signal.throwIfAborted()
  target.assertCurrent()
  return { ...request, mediaTurnOverrides: overrides }
}
