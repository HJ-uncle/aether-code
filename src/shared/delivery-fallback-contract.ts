import { normalizeRelativeDotSegments } from './path-safety'
import { stripTrailingMaterialBindings } from './project-material-contract'

export const MAX_WORKSPACE_FILE_DOWNLOAD_BYTES = 50 * 1024 * 1024

const DELIVERY_GUIDANCE = '\n\n<!--aether-delivery:v1-->\n文件交付规则：deliver_files 因大小或本轮总容量超限而失败时，保留已生成的原件，在回复里提供当前会话的工作区文件链接，并说明原件未登记。不要仅为满足登记上限重新编码、压缩、降低质量、拆分、覆盖或删除原件，也不要为此重试登记。用户明确要求的转码或压缩仍按任务执行。\n<!--/aether-delivery-->'
const REFERENCE_FOOTER = /\r?\n<!--aether-refs:[^\r\n]*-->[ \t]*(?:\r?\n)?$/

function guidanceOffset(message: string): number {
  const end = REFERENCE_FOOTER.exec(message)?.index ?? message.length
  return stripTrailingMaterialBindings(message.slice(0, end)).length
}

export function withOriginalDeliveryGuidance(message: string): string {
  const end = guidanceOffset(message)
  const body = message.slice(0, end)
  if (!body.trim() || /^\/[\w-]+(?:\s|$)/.test(body.trimStart()) || body.endsWith(DELIVERY_GUIDANCE)) return message
  return `${body}${DELIVERY_GUIDANCE}${message.slice(end)}`
}

export function stripOriginalDeliveryGuidance(message: string): string {
  const end = guidanceOffset(message)
  const body = message.slice(0, end)
  return body.endsWith(DELIVERY_GUIDANCE)
    ? body.slice(0, -DELIVERY_GUIDANCE.length) + message.slice(end)
    : message
}

interface DeliveryAttempt {
  name: string
  state: string
  args: string
  result: string
  metadata?: Record<string, unknown>
}

export interface DeliveryFallbackCandidate {
  path: string
  reason: 'file-size' | 'total-size'
}

export function deliveryFallbackCandidates(tools: readonly DeliveryAttempt[]): DeliveryFallbackCandidate[] {
  const candidates = new Map<string, DeliveryFallbackCandidate>()
  for (const tool of tools) {
    if (tool.name !== 'deliver_files' || tool.state !== 'error' || tool.metadata?.code !== 'FINAL_DELIVERY_FAILED' || tool.metadata.notExecuted === true) continue
    const result = tool.result.trim()
    const reason = result === 'Result file must be a regular file no larger than 32 MiB' ? 'file-size'
      : result === 'Result files exceed the 128 MiB total limit' ? 'total-size' : null
    if (!reason) continue
    let input: { items?: unknown } | null
    try { input = JSON.parse(tool.args) } catch { continue }
    if (!Array.isArray(input?.items) || input.items.length > 16) continue
    for (const item of input.items as unknown[]) {
      if (!item || typeof item !== 'object' || !('path' in item) || typeof item.path !== 'string' ||
          !Object.keys(item).every(key => key === 'path' || key === 'name')) continue
      const path = normalizeRelativeDotSegments(item.path)
      if (!path || path.length > 4096 || /[\u0000-\u001f\u007f*?"<>|]/.test(path)) continue
      if (candidates.get(path)?.reason !== 'total-size') candidates.set(path, { path, reason })
    }
  }
  return Array.from(candidates.values())
}
