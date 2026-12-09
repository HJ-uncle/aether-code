import type { TestResult } from '@renderer/core/engine/models'
import type { ModelKind } from '@shared/model-kind'
import { ImageHostCapabilityError } from '../../core/engine/model-settings-request'

export const GATEWAY_BATCH_TEST_CONCURRENCY = 10

/** Runs async tasks with a sliding concurrency pool: as soon as one finishes, the next starts immediately. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  shouldContinue: () => boolean = () => true
): Promise<R[]> {
  if (!items.length || !shouldContinue()) return []
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length))
  const results: R[] = []
  let cursor = 0
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length && shouldContinue()) {
      const item = items[cursor++]
      results.push(await worker(item))
    }
  }
  await Promise.all(Array.from({ length: limit }, runWorker))
  return results
}

export interface ModelConnectionFeedback { kind: 'ok' | 'info' | 'error'; message: string }
export function modelConnectionError(cause: unknown): ModelConnectionFeedback {
  return cause instanceof ImageHostCapabilityError ? { kind: 'info', message: cause.message } : { kind: 'error', message: '暂时无法联系引擎，请确认引擎已启动后重试。' }
}

/** Reading a catalog entry proves neither support for generation nor permission to create media. */
export function modelConnectionFeedback(result: TestResult, kindOrImage: boolean | ModelKind): ModelConnectionFeedback {
  const kind: ModelKind = typeof kindOrImage === 'boolean' ? (kindOrImage ? 'image' : 'chat') : kindOrImage
  const latency = typeof result.latency === 'number' && Number.isFinite(result.latency) ? `（${result.latency} ms）` : ''
  if (result.verification === 'unverified') {
    const fallback = kind === 'video'
      ? '未验证视频端点权限（未发起付费生成），可在画布节点中试运行。'
      : kind === 'audio'
        ? '未验证音频连接（未发起付费调用），可在任务执行时验证。'
        : '未能查询模型资料，可在 Work 中尝试出图。'
    return { kind: 'info', message: result.error || fallback }
  }
  if (!result.success) return { kind: 'error', message: result.error ? `连接失败：${result.error}` : '连接失败，请检查地址和凭据。' }
  if (result.verification === 'image-metadata') return { kind: 'ok', message: `连接已核验：已读取模型信息${latency}，尚未实际出图。` }
  if (result.verification === 'voices-list') {
    const count = result.voices?.length ?? 0
    return { kind: 'ok', message: `连接已核验${latency}：已读取 ${count} 个可用音色，尚未实际生成语音。` }
  }
  if (result.verification === 'media-metadata') {
    return { kind: 'ok', message: `连接已核验${latency}：已读取模型信息，尚未实际发起${kind === 'video' ? '视频生成' : '音频处理'}。` }
  }
  if (kind === 'image') return { kind: 'info', message: '引擎未确认图像模型资料，可在 Work 中尝试出图。' }
  if (kind === 'video' || kind === 'audio') return { kind: 'info', message: `未核验${kind === 'video' ? '视频' : '音频'}端点，可在画布节点中实测。` }
  return { kind: 'ok', message: `连接正常${latency}${result.thinkingSupported ? ' · 支持推理输出' : ''}` }
}
