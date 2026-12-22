export const REASONING_EFFORT_MAX_LENGTH = 64
export const REASONING_EFFORT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/
export const SUPPORTED_REASONING_EFFORTS_MAX_ITEMS = 16

export const DEFAULT_REASONING_EFFORT_TIERS = ['low', 'high', 'max'] as const
export const DEFAULT_THINKING_MODE = 'high' as const

const DISABLE_EFFORT_WORDS = new Set(['none', 'disabled'])
const RESERVED_THINKING_MODE_ALIASES = new Set(['auto', 'off', 'on'])

export const KNOWN_REASONING_EFFORT_LABELS: Record<string, string> = {
  xhigh: 'XHigh',
}

export function normalizeReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > REASONING_EFFORT_MAX_LENGTH) return undefined
  if (!REASONING_EFFORT_PATTERN.test(trimmed)) return undefined
  if (RESERVED_THINKING_MODE_ALIASES.has(trimmed.toLowerCase())) return undefined
  return trimmed
}

export function isValidReasoningEffort(value: unknown): value is string {
  return normalizeReasoningEffort(value) !== undefined
}

export function isDisableReasoningEffort(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return DISABLE_EFFORT_WORDS.has(value.trim().toLowerCase())
}

export function isActiveReasoningEffort(value: unknown): boolean {
  const normalized = normalizeReasoningEffort(value)
  return normalized !== undefined && !isDisableReasoningEffort(normalized)
}

export function validateSupportedReasoningEfforts(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('可选思考档位列表必须是字符串数组。')
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    const normalized = normalizeReasoningEffort(item)
    if (!normalized) {
      throw new Error('思考档位须为 1–64 位字母、数字或 . _ : - 组成的标识。')
    }
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
    if (result.length > SUPPORTED_REASONING_EFFORTS_MAX_ITEMS) {
      throw new Error(`可选思考档位最多设置 ${SUPPORTED_REASONING_EFFORTS_MAX_ITEMS} 项。`)
    }
  }
  return result
}

export function extractActiveReasoningEfforts(values: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    const normalized = normalizeReasoningEffort(item)
    if (!normalized || isDisableReasoningEffort(normalized)) continue
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
    if (result.length >= SUPPORTED_REASONING_EFFORTS_MAX_ITEMS) break
  }
  return result
}

export function parseReasoningEffortListInput(raw: string): { efforts: string[]; invalid: string[]; tooMany: boolean } {
  const tokens = raw
    .split(/[\s,，、;；\n]+/)
    .map(item => item.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  const efforts: string[] = []
  const invalid: string[] = []
  let tooMany = false
  for (const token of tokens) {
    const normalized = normalizeReasoningEffort(token)
    if (!normalized || isDisableReasoningEffort(normalized)) {
      invalid.push(token)
      continue
    }
    if (seen.has(normalized)) continue
    if (efforts.length >= SUPPORTED_REASONING_EFFORTS_MAX_ITEMS) {
      tooMany = true
      continue
    }
    seen.add(normalized)
    efforts.push(normalized)
  }
  return { efforts, invalid, tooMany }
}

export function formatReasoningEffortLabel(effort: string): string {
  const normalized = effort.trim()
  if (!normalized) return normalized
  const known = KNOWN_REASONING_EFFORT_LABELS[normalized.toLowerCase()]
  if (known) return known
  return normalized
    .split(/[._:-]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

export function resolveDefaultReasoningEffort(supported?: readonly string[] | null): string {
  const tiers = supported ? extractActiveReasoningEfforts(supported) : []
  const active = tiers.length > 0 ? tiers : [...DEFAULT_REASONING_EFFORT_TIERS]
  if (active.includes(DEFAULT_THINKING_MODE)) return DEFAULT_THINKING_MODE
  if (active.includes('medium')) return 'medium'
  return active[Math.floor(active.length / 2)] ?? DEFAULT_THINKING_MODE
}
