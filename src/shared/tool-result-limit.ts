export const TOOL_RESULT_TEXT_LIMIT = 64 * 1024

const TOOL_RESULT_JSON_DEPTH = 6
const TOOL_RESULT_JSON_ARRAY_ITEMS = 32
const TOOL_RESULT_JSON_OBJECT_KEYS = 32
const TOOL_RESULT_JSON_STRING_CHARS = 16 * 1024
const OMITTED = '[内容过长，已省略]'

export function boundedToolResultText(text: string): string {
  if (text.length <= TOOL_RESULT_TEXT_LIMIT) return text
  const head = Math.floor(TOOL_RESULT_TEXT_LIMIT / 2)
  return `${text.slice(0, head)}\n\n${OMITTED}\n\n${text.slice(-(TOOL_RESULT_TEXT_LIMIT - head))}`
}

function boundedClone(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return value.length <= TOOL_RESULT_JSON_STRING_CHARS
      ? value
      : `${value.slice(0, TOOL_RESULT_JSON_STRING_CHARS)}${OMITTED}`
  }
  if (value === null || typeof value !== 'object') return value
  if (ancestors.has(value)) return OMITTED
  if (depth >= TOOL_RESULT_JSON_DEPTH) return OMITTED
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const entries = value.slice(0, TOOL_RESULT_JSON_ARRAY_ITEMS).map(item => boundedClone(item, depth + 1, ancestors))
      if (value.length > TOOL_RESULT_JSON_ARRAY_ITEMS) entries.push(OMITTED)
      return entries
    }
    const entries: Array<[string, unknown]> = []
    let omitted = false
    for (const key in value) {
      if (entries.length >= TOOL_RESULT_JSON_OBJECT_KEYS) {
        omitted = true
        break
      }
      entries.push([key, value[key]])
    }
    const clone: Record<string, unknown> = {}
    for (const [key, item] of entries) clone[key] = boundedClone(item, depth + 1, ancestors)
    if (omitted) clone.__omitted__ = OMITTED
    return clone
  } finally {
    ancestors.delete(value)
  }
}

/** Serialize only a bounded view so a media payload cannot exhaust the renderer heap. */
export function boundedToolResultJson(value: unknown): string {
  try {
    const json = JSON.stringify(boundedClone(value, 0, new WeakSet()), null, 2)
    return boundedToolResultText(json ?? String(value))
  } catch {
    return OMITTED
  }
}
