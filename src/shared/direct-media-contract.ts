import { readMediaTurnOverrides } from './media-turn-overrides-contract'
import { isMediaConnectionRef } from './model-kind'
import { mediaAspectPair } from './media-resolution'

export const DIRECT_MEDIA_CAPABILITY = 'directMediaV1'
export const DIRECT_MEDIA_UNAVAILABLE = '当前引擎尚未支持直接媒体生成，消息尚未发送。请更新配套引擎，或改用对话模型委派生成。'
export const DIRECT_MEDIA_INVALID = '直接媒体生成请求无效，请检查模型连接、用途和参数。'
export const DIRECT_MEDIA_OPERATIONS = {
  video: 'text-to-video',
  audioTts: 'text-to-speech',
  audioMusic: 'text-to-music'
} as const
export const DIRECT_MEDIA_FIELDS = {
  video: ['aspectRatio', 'resolution', 'duration'],
  audioTts: ['voiceId', 'speed'],
  audioMusic: ['duration', 'outputFormat']
} as const
export type DirectMediaSlot = keyof typeof DIRECT_MEDIA_OPERATIONS
export type DirectMediaOperation = typeof DIRECT_MEDIA_OPERATIONS[DirectMediaSlot]
type Params<Slot extends DirectMediaSlot> = {
  [Field in typeof DIRECT_MEDIA_FIELDS[Slot][number]]?: Field extends 'speed' ? number : string
}
export type DirectMediaRequest<Slot extends DirectMediaSlot = DirectMediaSlot> = {
  version: 1
  slot: Slot
  connectionId: string
  operation: typeof DIRECT_MEDIA_OPERATIONS[Slot]
  params: Params<Slot>
}
export interface DirectMediaModelConfig {
  operation?: unknown
  voiceId?: unknown
  speed?: unknown
}
export interface DirectMediaRoute {
  model?: unknown
  modelRef?: unknown
  expectedModel?: unknown
  expectedModelRef?: unknown
  requiredModelKind?: unknown
  videoGenerationModelRef?: unknown
  audioTtsModelRef?: unknown
  audioMusicModelRef?: unknown
  mediaConfig?: DirectMediaModelConfig
}

function invalid(): never { throw new Error(DIRECT_MEDIA_INVALID) }
function plain(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !fields.includes(key))) invalid()
  return value as Record<string, unknown>
}

/** Frozen V1 route: direct text generation never borrows delegated-tool or image-edit semantics. */
export function readDirectMedia(value: unknown, route?: DirectMediaRoute): DirectMediaRequest {
  const input = plain(value, ['version', 'slot', 'connectionId', 'operation', 'params'])
  if (input.version !== 1 || typeof input.slot !== 'string' || !Object.hasOwn(DIRECT_MEDIA_OPERATIONS, input.slot) ||
    !isMediaConnectionRef(input.connectionId)) invalid()
  const slot = input.slot as DirectMediaSlot
  if (input.operation !== DIRECT_MEDIA_OPERATIONS[slot]) invalid()
  const raw = plain(input.params, DIRECT_MEDIA_FIELDS[slot])
  // An empty parameter object explicitly retains every model default.
  const overrides = Object.keys(raw).length
    ? readMediaTurnOverrides({ version: 1, [slot]: { connectionId: input.connectionId, ...raw } })
    : { version: 1 as const, [slot]: { connectionId: input.connectionId } }
  if (!overrides) invalid()
  let values: Record<string, unknown>
  if (slot === 'video') {
    const params = overrides.video
    if (!params) invalid()
    const { connectionId: _, ...rest } = params
    if (rest.resolution === '1080p' && !mediaAspectPair(rest.aspectRatio ?? '')) invalid()
    values = rest
  } else if (slot === 'audioTts') {
    const params = overrides.audioTts
    if (!params) invalid()
    const { connectionId: _, ...rest } = params
    if (rest.speed !== undefined && (rest.speed < 0.7 || rest.speed > 1.2)) invalid()
    values = rest
  } else {
    const params = overrides.audioMusic
    if (!params) invalid()
    const { connectionId: _, ...rest } = params
    values = rest
  }
  if (route) {
    if (route.requiredModelKind !== undefined || route.videoGenerationModelRef !== undefined ||
      route.audioTtsModelRef !== undefined || route.audioMusicModelRef !== undefined) invalid()
    if (route.model !== input.connectionId && route.modelRef !== input.connectionId) {
      throw new Error('直接媒体模型连接与主模型不一致，请重新选择。')
    }
    if (route.expectedModel !== undefined && route.model !== route.expectedModel ||
      route.expectedModelRef !== undefined && route.modelRef !== route.expectedModelRef) {
      throw new Error('直接媒体模型连接与主模型不一致，请重新选择。')
    }
    if (route.mediaConfig?.operation !== undefined && route.mediaConfig.operation !== input.operation) invalid()
    if (slot === 'audioTts' && route.mediaConfig) {
      if (typeof (values as { voiceId?: unknown }).voiceId !== 'string' &&
        (typeof route.mediaConfig.voiceId !== 'string' || !route.mediaConfig.voiceId.trim())) {
        throw new Error('请选择配音音色，或在模型设置中配置默认音色。')
      }
      const speed = (values as { speed?: unknown }).speed ?? route.mediaConfig?.speed
      if (typeof speed === 'number' && (!Number.isFinite(speed) || speed < 0.7 || speed > 1.2 || Number(speed.toFixed(2)) !== speed)) {
        throw new Error('直接配音语速须为 0.7 至 1.2 倍，请调整本轮参数或模型默认语速。')
      }
    }
  }
  return { version: 1, slot, connectionId: input.connectionId, operation: DIRECT_MEDIA_OPERATIONS[slot], params: values } as DirectMediaRequest
}

export function directMediaForChat(body: unknown): DirectMediaRequest | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'directMedia')) return undefined
  const input = body as Record<string, unknown>
  if (typeof input.message !== 'string' || !input.message.trim() || input.toolResponse !== undefined ||
    input.continuation !== undefined || input.runId !== undefined || input.imageGenerationModelRef !== undefined ||
    input.imageEditBase !== undefined || input.mediaTurnOverrides !== undefined || input.attachments !== undefined ||
    input.knowledgeBases !== undefined || input.skills !== undefined || input.mcpServers !== undefined || input.toolkits !== undefined ||
    input.agentId !== undefined || input.collaborators !== undefined) invalid()
  return readDirectMedia(input.directMedia, {
    model: input.model, modelRef: input.modelRef,
    expectedModel: input.expectedModel, expectedModelRef: input.expectedModelRef,
    requiredModelKind: input.requiredModelKind,
    videoGenerationModelRef: input.videoGenerationModelRef,
    audioTtsModelRef: input.audioTtsModelRef, audioMusicModelRef: input.audioMusicModelRef,
    mediaConfig: input.mediaConfig as DirectMediaModelConfig | undefined
  })
}

export function sameDirectMedia(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return left === right
  try { return JSON.stringify(readDirectMedia(left)) === JSON.stringify(readDirectMedia(right)) }
  catch { return false }
}
