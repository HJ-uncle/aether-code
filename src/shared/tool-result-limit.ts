export const TOOL_RESULT_TEXT_LIMIT = 64 * 1024

const TOOL_RESULT_JSON_DEPTH = 6
const TOOL_RESULT_JSON_ARRAY_ITEMS = 32
const TOOL_RESULT_JSON_OBJECT_KEYS = 32
const TOOL_RESULT_JSON_STRING_CHARS = 16 * 1024
const OMITTED = '[内容过长，已省略]'
/** 9 MiB 原始像素 ≈ 12.58M Base64 字符，与引擎原生图片预算一致；整图保留，半截 Base64 无法渲染。 */
export const TOOL_RESULT_IMAGE_CHAR_LIMIT = 12_582_912
/** 与会话解析器的内联图片提取保持同一字符集，避免两处截断点口径不一致。 */
const IMAGE_DATA_URL_RUN = /data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[^\s"'<>\\)\]}]*/gi

export function boundedToolResultText(text: string): string {
  if (text.length <= TOOL_RESULT_TEXT_LIMIT) return text
  const head = Math.floor(TOOL_RESULT_TEXT_LIMIT / 2)
  return `${text.slice(0, head)}\n\n${OMITTED}\n\n${text.slice(-(TOOL_RESULT_TEXT_LIMIT - head))}`
}

function boundedClone(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    // 图片 data URL 是用户期望看到渲染结果的载荷；截半会留下无法渲染的 Base64。
    if (/^data:image\//i.test(value) && value.length <= TOOL_RESULT_IMAGE_CHAR_LIMIT) return value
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
    return boundedToolResultTextKeepingImages(json ?? String(value))
  } catch {
    return OMITTED
  }
}

/**
 * 散文预算只裁剪非图片文本：完整保留预算内的图片 data URL，
 * 否则 read_file 等图片回执会在解析前被截成无法渲染的 JSON 碎片。
 */
export function boundedToolResultTextKeepingImages(text: string): string {
  if (text.length <= TOOL_RESULT_TEXT_LIMIT) return text
  let out = ''
  let cursor = 0
  let kept = false
  for (const match of text.matchAll(IMAGE_DATA_URL_RUN)) {
    const url = match[0]
    const start = match.index ?? 0
    if (url.length > TOOL_RESULT_IMAGE_CHAR_LIMIT) continue
    kept = true
    out += boundedToolResultText(text.slice(cursor, start))
    out += url
    cursor = start + url.length
  }
  if (!kept) return boundedToolResultText(text)
  return out + boundedToolResultText(text.slice(cursor))
}
