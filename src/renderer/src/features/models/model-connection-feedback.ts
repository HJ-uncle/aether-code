import type { TestResult } from '@renderer/core/engine/models'
import { ImageHostCapabilityError } from '../../core/engine/model-settings-request'

export interface ModelConnectionFeedback { kind: 'ok' | 'info' | 'error'; message: string }
export function modelConnectionError(cause: unknown): ModelConnectionFeedback {
  return cause instanceof ImageHostCapabilityError ? { kind: 'info', message: cause.message } : { kind: 'error', message: '暂时无法联系引擎，请确认引擎已启动后重试。' }
}

/** Reading a catalog entry proves neither support for generation nor permission to create an image. */
export function modelConnectionFeedback(result: TestResult, image: boolean): ModelConnectionFeedback {
  if (result.verification === 'unverified') return { kind: 'info', message: result.error || '未能查询模型资料，可在 Work 中尝试出图。' }
  if (!result.success) return { kind: 'error', message: result.error ? `连接失败：${result.error}` : '连接失败，请检查地址和凭据。' }
  if (result.verification === 'image-metadata') return { kind: 'ok', message: '已读取模型信息，尚未实际出图。' }
  if (image) return { kind: 'info', message: '引擎未确认图像模型资料，可在 Work 中尝试出图。' }
  const latency = typeof result.latency === 'number' && Number.isFinite(result.latency) ? `（${result.latency} ms）` : ''
  return { kind: 'ok', message: `连接正常${latency}${result.thinkingSupported ? ' · 支持推理输出' : ''}` }
}
