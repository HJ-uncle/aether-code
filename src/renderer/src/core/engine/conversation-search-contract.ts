/**
 * 会话搜索契约（F1）与纯函数解析工具。
 *
 * 与引擎侧 `/conversation/search/stream` SSE 契约对齐：请求参数经过归一化后
 * 以 JSON 发送；响应为逐帧 SSE，帧类型包括 progress / hit / done / error。
 * 这里只放纯类型与纯函数，便于渲染层与纯函数单测直接复用。
 */

export const CONVERSATION_SEARCH_DEBOUNCE_MS = 300
export const CONVERSATION_SEARCH_HIGH_HIT_THRESHOLD = 40
export const CONVERSATION_SEARCH_HIGH_HIT_MULTIPLIER = 3
export const CONVERSATION_SEARCH_MAX_ADAPTIVE_DEBOUNCE_MS = 1200
export const CONVERSATION_SEARCH_SHORT_QUERY_DEBOUNCE_MS = 450
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200
export const DEFAULT_MAX_SNIPPETS = 8
export const MAX_SNIPPETS = 20
export const DEFAULT_TIMEOUT_MS = 15000
export const MAX_TIMEOUT_MS = 30000

export type ConversationSearchRole = 'user' | 'assistant'
export type ConversationSearchMatchMode = 'literal' | 'regex'
export type ConversationSearchCaseMode = 'smart' | 'sensitive' | 'insensitive'
export type ConversationSearchSort = 'recent' | 'matches' | 'relevance'
export type ConversationSearchTimePreset = 'all' | '24h' | '7d' | '30d'
export type ConversationSearchRoleFilter = 'all' | 'user' | 'assistant'

/** 从搜索结果跳入会话时附带的词级高亮上下文。 */
export interface ConversationSearchHighlightTarget {
  query: string
  matchMode: ConversationSearchMatchMode
  caseMode: ConversationSearchCaseMode
  /** 点击的片段原文，用于在同条长消息存在多处命中时优先滚到对应上下文。 */
  snippetText?: string
}

export interface ConversationSearchRequest {
  query: string
  matchMode?: ConversationSearchMatchMode
  caseMode?: ConversationSearchCaseMode
  sessionId?: string
  sessionIds?: string[]
  cursor?: string
  limit?: number
  maxSnippets?: number
  maxSnippetsPerSession?: number
  timeoutMs?: number
  roles?: ConversationSearchRole[]
  sinceMs?: number
  untilMs?: number
  sort?: ConversationSearchSort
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
  latestMatchedAt?: number
  relevanceScore?: number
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

function normalizeIncompleteSessions(value: unknown): number {
  if (Array.isArray(value)) return value.length
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  return 0
}

/**
 * 将已解析的 SSE data 对象（配合可选的命名 event 字段）归一化为搜索事件。
 * 供主进程 IPC 流式桥（StreamEvent）与纯文本 SSE 分块解析共用。
 */
export function parseConversationSearchEventPayload(
  payload: unknown,
  eventName = ''
): ConversationSearchSseEvent | null {
  if (!isRecord(payload)) return null
  const rawType = typeof payload.type === 'string' ? payload.type : eventName
  switch (rawType) {
    case 'start': {
      const totalSessions = typeof payload.totalSessions === 'number' && Number.isFinite(payload.totalSessions)
        ? Math.max(0, Math.trunc(payload.totalSessions))
        : undefined
      if (totalSessions === undefined) return null
      return {
        type: 'progress',
        progress: { scanned: 0, total: totalSessions, scannedSessions: 0, totalSessions }
      }
    }
    case 'progress': {
      const progress = isRecord(payload.progress) ? payload.progress : payload
      return { type: 'progress', progress: progress as unknown as ConversationSearchProgress }
    }
    case 'hit': {
      const hit = isRecord(payload.hit) ? payload.hit : payload
      return { type: 'hit', hit: hit as unknown as ConversationSearchHit }
    }
    case 'done': {
      const rawDone = isRecord(payload.done) ? payload.done : payload
      return {
        type: 'done',
        done: {
          hasMore: Boolean(rawDone.hasMore),
          nextCursor: typeof rawDone.nextCursor === 'string' ? rawDone.nextCursor : null,
          truncated: Boolean(rawDone.truncated),
          timedOut: Boolean(rawDone.timedOut),
          incompleteSessions: normalizeIncompleteSessions(rawDone.incompleteSessions)
        }
      }
    }
    case 'error': {
      const error = isRecord(payload.error) ? payload.error : payload
      return { type: 'error', error: error as unknown as ConversationSearchError }
    }
    default:
      return null
  }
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
  return parseConversationSearchEventPayload(payload, eventName)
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

const UPPERCASE_LETTER_RE = /\p{Lu}/u

/**
 * 与引擎侧一致的 Smart Case 判定：
 * - sensitive -> true，insensitive -> false
 * - smart 下字面量模式出现任意大写字母即区分大小写；正则模式忽略 `\S`/`\D`/`\W`/`\P{...}` 等转义元字符。
 */
export function resolveConversationSearchCaseSensitive(
  query: string,
  matchMode: ConversationSearchMatchMode,
  caseMode: ConversationSearchCaseMode
): boolean {
  if (caseMode === 'sensitive') return true
  if (caseMode === 'insensitive') return false
  if (matchMode === 'literal') return UPPERCASE_LETTER_RE.test(query)
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]
    if (ch === '\\') {
      const next = query[i + 1]
      if (!next) break
      if ((next === 'p' || next === 'P' || next === 'k' || next === 'u') && query[i + 2] === '{') {
        const close = query.indexOf('}', i + 3)
        i = close >= 0 ? close : query.length
        continue
      }
      i += 1
      continue
    }
    if (UPPERCASE_LETTER_RE.test(ch)) return true
  }
  return false
}

/**
 * 渲染侧零往返预校验：正则模式下提前捕获非法语法，阻止无效请求发出并给出可读提示。
 */
export function validateConversationSearchQuery(
  query: string,
  matchMode: ConversationSearchMatchMode
): { ok: true } | { ok: false; message: string } {
  if (matchMode !== 'regex') return { ok: true }
  const trimmed = query.trim()
  if (!trimmed) return { ok: true }
  try {
    new RegExp(trimmed, 'u')
    return { ok: true }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `正则表达式无效：${detail}` }
  }
}

export interface AdaptiveDebounceContext {
  query: string
  matchMode: ConversationSearchMatchMode
  previousHitCount: number
  previousTruncated: boolean
}

/**
 * 自适应防抖（高命中降频）：
 * - 显式 baseMs === 0 时保持 0（不额外延迟）
 * - 上一次查询高命中（命中数 >= 阈值或结果被截断）时放大防抖时间，避免连续键入反复触发全量扫描
 * - 1~2 字符短查询在字面量/正则下也易产生大量中间命中，适度拉长防抖
 */
export function computeConversationSearchDebounceMs(
  baseMs: number,
  context: AdaptiveDebounceContext
): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0
  const highHit = context.previousTruncated || context.previousHitCount >= CONVERSATION_SEARCH_HIGH_HIT_THRESHOLD
  let delay = baseMs
  if (highHit) {
    delay = Math.max(delay, baseMs * CONVERSATION_SEARCH_HIGH_HIT_MULTIPLIER)
  }
  const trimmedLen = context.query.trim().length
  if (trimmedLen > 0 && trimmedLen < 3) {
    delay = Math.max(delay, CONVERSATION_SEARCH_SHORT_QUERY_DEBOUNCE_MS)
  } else if (context.matchMode === 'regex' && !highHit) {
    delay = Math.max(delay, Math.round(baseMs * 1.35))
  }
  return Math.min(CONVERSATION_SEARCH_MAX_ADAPTIVE_DEBOUNCE_MS, Math.trunc(delay))
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 将轻量时间预设映射为引擎请求的 `sinceMs` 下界（毫秒时间戳）。
 * 选 `all` 时返回 `{}`，不附加时间筛选。
 */
export function resolveConversationSearchTimeBounds(
  preset: ConversationSearchTimePreset,
  nowMs: number = Date.now()
): { sinceMs?: number; untilMs?: number } {
  if (!Number.isFinite(nowMs)) return {}
  switch (preset) {
    case '24h':
      return { sinceMs: Math.max(0, Math.trunc(nowMs - DAY_MS)) }
    case '7d':
      return { sinceMs: Math.max(0, Math.trunc(nowMs - 7 * DAY_MS)) }
    case '30d':
      return { sinceMs: Math.max(0, Math.trunc(nowMs - 30 * DAY_MS)) }
    case 'all':
    default:
      return {}
  }
}

/**
 * 将角色筛选快捷态转为引擎 `roles` 请求参数；`all` 返回 undefined（沿用默认用户+助手）。
 */
export function resolveConversationSearchRoles(
  filter: ConversationSearchRoleFilter
): ConversationSearchRole[] | undefined {
  if (filter === 'user') return ['user']
  if (filter === 'assistant') return ['assistant']
  return undefined
}

const MAX_LOCAL_TEXT_MATCHES = 128
const MAX_LOCAL_ZERO_WIDTH_ADVANCES = 10_000

function advanceUtf16CodePoint(text: string, index: number): number {
  if (index >= text.length) return text.length + 1
  const code = text.charCodeAt(index)
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1)
    if (next >= 0xdc00 && next <= 0xdfff) return index + 2
  }
  return index + 1
}

export type LocalTextMatchResult =
  | { ok: true; matches: Array<[number, number]>; caseSensitive: boolean }
  | { ok: false; message: string }

/**
 * 渲染侧统一纯文本 / 正则匹配器，与引擎侧 Smart Case 与零宽安全推进规则对齐。
 * 供跳入会话后的关键词高亮与单会话本地即时查找共用。
 */
export function findConversationSearchTextMatches(
  text: string,
  query: string,
  matchMode: ConversationSearchMatchMode,
  caseMode: ConversationSearchCaseMode,
  maxMatches: number = MAX_LOCAL_TEXT_MATCHES
): LocalTextMatchResult {
  const trimmed = query.trim()
  const caseSensitive = resolveConversationSearchCaseSensitive(trimmed, matchMode, caseMode)
  if (!trimmed || !text || maxMatches <= 0) {
    return { ok: true, matches: [], caseSensitive }
  }

  if (matchMode === 'literal') {
    const haystack = caseSensitive ? text : text.toLowerCase()
    const needle = caseSensitive ? trimmed : trimmed.toLowerCase()
    if (!needle) return { ok: true, matches: [], caseSensitive }
    const matches: Array<[number, number]> = []
    let pos = 0
    while (pos <= haystack.length - needle.length && matches.length < maxMatches) {
      const found = haystack.indexOf(needle, pos)
      if (found === -1) break
      const end = found + needle.length
      matches.push([found, end])
      pos = end
    }
    return { ok: true, matches, caseSensitive }
  }

  let regex: RegExp
  try {
    regex = new RegExp(trimmed, caseSensitive ? 'gu' : 'giu')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `正则表达式无效：${detail}` }
  }

  const matches: Array<[number, number]> = []
  let zeroWidthSteps = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null && matches.length < maxMatches) {
    const start = match.index
    const len = match[0].length
    if (len > 0) {
      matches.push([start, start + len])
      continue
    }
    zeroWidthSteps += 1
    if (zeroWidthSteps > MAX_LOCAL_ZERO_WIDTH_ADVANCES) break
    const nextIndex = advanceUtf16CodePoint(text, start)
    if (nextIndex > text.length) break
    regex.lastIndex = nextIndex
  }
  return { ok: true, matches, caseSensitive }
}


