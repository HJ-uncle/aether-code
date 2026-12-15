/**
 * 会话搜索契约（F1）与纯函数解析工具。
 *
 * 与引擎侧 `/conversation/search/stream` SSE 契约对齐：请求参数经过归一化后
 * 以 JSON 发送；响应为逐帧 SSE，帧类型包括 progress / hit / done / error。
 * 这里只放纯类型与纯函数，便于渲染层与纯函数单测直接复用。
 */

export const CONVERSATION_SEARCH_DEBOUNCE_MS = 300
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200
export const DEFAULT_MAX_SNIPPETS = 8
export const MAX_SNIPPETS = 20
export const DEFAULT_TIMEOUT_MS = 15000

export type ConversationSearchRole = 'user' | 'assistant'

export interface ConversationSearchRequest {
  query: string
  sessionId?: string
  sessionIds?: string[]
  cursor?: string
  limit?: number
  maxSnippets?: number
  maxSnippetsPerSession?: number
  timeoutMs?: number
  roles?: ConversationSearchRole[]
}

/** 片段中的高亮区间：兼容元组 [start, end] 与对象 { start, end } 两种线格式。 */
export type ConversationSearchMatchRange =
  | readonly [start: number, end: number]
  | { readonly start: number; readonly end: number }

export interface ConversationSearchSnippet {
  text: string
  matchRanges: ConversationSearchMatchRange[]
  role?: ConversationSearchRole
  messageId?: string
  turnId?: string
  runId?: string
  createdAt?: number
  field?: string
}

export interface ConversationSearchHit {
  sessionId: string
  sessionTitle?: string
  messageId?: string
  role?: ConversationSearchRole
  turnId?: string
  runId?: string
  timestamp?: number
  totalMatches?: number
  moreHitsInSession?: boolean
  backend?: 'jsonl' | 'sqlite'
  completeness?: 'complete' | 'sqlite_compacted' | 'partial_read'
  snippets: ConversationSearchSnippet[]
}

export interface ConversationSearchProgress {
  scanned: number
  total?: number
  scannedSessions?: number
  totalSessions?: number
  hits?: number
}

export interface ConversationSearchDone {
  hasMore: boolean
  nextCursor?: string | null
  truncated?: boolean
  timedOut?: boolean
  incompleteSessions?: number
}

export interface ConversationSearchError {
  message: string
  code?: string | number
  status?: number
}

export type ConversationSearchSseEvent =
  | { type: 'progress'; progress: ConversationSearchProgress }
  | { type: 'hit'; hit: ConversationSearchHit }
  | { type: 'done'; done: ConversationSearchDone }
  | { type: 'error'; error: ConversationSearchError }

export interface ConversationSearchSseParseResult {
  events: ConversationSearchSseEvent[]
  /** 尚未收到空行终止符的残余帧，需在下一个分块前拼回。 */
  buffer: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSseDataBlock(block: string): ConversationSearchSseEvent | null {
  let eventName = ''
  const dataLines: string[] = []
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
    let value = colon === -1 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value.trim()
    else if (field === 'data') dataLines.push(value)
  }
  if (!dataLines.length) return null
  const data = dataLines.join('\n').trim()
  if (!data || data === '[DONE]') return null
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return null
  }
  if (!isRecord(payload)) return null
  const rawType = typeof payload.type === 'string' ? payload.type : eventName
  switch (rawType) {
    case 'progress': {
      const progress = isRecord(payload.progress) ? payload.progress : payload
      return { type: 'progress', progress: progress as unknown as ConversationSearchProgress }
    }
    case 'hit': {
      const hit = isRecord(payload.hit) ? payload.hit : payload
      return { type: 'hit', hit: hit as unknown as ConversationSearchHit }
    }
    case 'done': {
      const done = isRecord(payload.done) ? payload.done : payload
      return { type: 'done', done: done as unknown as ConversationSearchDone }
    }
    case 'error': {
      const error = isRecord(payload.error) ? payload.error : payload
      return { type: 'error', error: error as unknown as ConversationSearchError }
    }
    default:
      return null
  }
}

/**
 * 消费一个 SSE 文本分块（可带上一轮残余缓冲），返回完整帧与新的残余缓冲。
 * 网络分块不保证落在帧边界，残余内容必须原样传给下一次调用。
 */
export function parseConversationSearchSseChunk(
  chunk: string,
  carry = ''
): ConversationSearchSseParseResult {
  const combined = carry + chunk
  const blocks = combined.split(/\r?\n\r?\n/)
  const buffer = blocks.pop() ?? ''
  const events: ConversationSearchSseEvent[] = []
  for (const block of blocks) {
    const event = parseSseDataBlock(block)
    if (event) events.push(event)
  }
  return { events, buffer }
}

export interface HighlightedTextSegment {
  text: string
  highlighted: boolean
}

function normalizeRange(
  range: ConversationSearchMatchRange,
  length: number
): readonly [number, number] | null {
  let start: number
  let end: number
  if (Array.isArray(range)) {
    start = Number(range[0])
    end = Number(range[1])
  } else {
    start = Number((range as { start: unknown }).start)
    end = Number((range as { end: unknown }).end)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  start = Math.min(length, Math.max(0, Math.trunc(start)))
  end = Math.min(length, Math.max(0, Math.trunc(end)))
  if (end <= start) return null
  return [start, end]
}

/**
 * 按 matchRanges 将 text 切分为普通/高亮片段。
 * 越界区间自动收窄，空区间与逆序区间被丢弃，重叠或相邻区间合并。
 */
export function sliceHighlightedText(
  text: string,
  matchRanges: readonly ConversationSearchMatchRange[]
): HighlightedTextSegment[] {
  if (!text) return []
  const length = text.length
  const normalized = (matchRanges ?? [])
    .map(range => normalizeRange(range, length))
    .filter((range): range is readonly [number, number] => range !== null)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])

  const merged: Array<[number, number]> = []
  for (const [start, end] of normalized) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }

  const segments: HighlightedTextSegment[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) segments.push({ text: text.slice(cursor, start), highlighted: false })
    segments.push({ text: text.slice(start, end), highlighted: true })
    cursor = end
  }
  if (cursor < length) segments.push({ text: text.slice(cursor), highlighted: false })
  return segments
}
