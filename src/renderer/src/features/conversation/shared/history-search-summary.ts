import { toolDisplayName } from '../../../core/engine/tool-labels'

interface HistorySearchArgs {
  query?: string
  messageId?: string
  messageIds?: string[]
  offset?: number
  contentOffset?: number
  toolArguments?: boolean
  imageIndex?: number
}

interface HistorySearchResultMessage {
  messageId?: string
  role?: string
  toolName?: string
  toolCallId?: string
  contentSource?: string
  content?: string
  contentOffset?: number
  contentChars?: number
  nextContentOffset?: number | null
}

interface HistorySearchResultPayload {
  messages: HistorySearchResultMessage[]
  totalMatches?: number
  missingMessageIds?: string[]
  filename?: string
}

export interface HistorySearchToolLike {
  args: string
  result?: string
}

const COMPACT_MAX_CHARS = 180

function formatNumber(value: number): string {
  return String(Math.max(0, Math.trunc(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function clampCompact(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > COMPACT_MAX_CHARS ? `${oneLine.slice(0, COMPACT_MAX_CHARS - 1)}…` : oneLine
}

function shortMessageId(id: string): string {
  const trimmed = id.trim()
  if (trimmed.length <= 16) return trimmed
  if (trimmed.startsWith('tool-result:')) {
    const tail = trimmed.slice(trimmed.lastIndexOf(':') + 1)
    if (tail && tail.length <= 16) return `…${tail}`
  }
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-6)}`
}

function parseArgs(argsJson: string): HistorySearchArgs | null {
  if (!argsJson) return null
  try {
    const raw: unknown = JSON.parse(argsJson)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    const parsed: HistorySearchArgs = {}
    if (typeof record.query === 'string' && record.query.trim()) parsed.query = record.query.trim()
    if (typeof record.messageId === 'string' && record.messageId.trim()) parsed.messageId = record.messageId.trim()
    if (Array.isArray(record.messageIds)) {
      const ids = record.messageIds
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map(item => item.trim())
      if (ids.length > 0) parsed.messageIds = [...new Set(ids)]
    }
    if (typeof record.offset === 'number' && Number.isSafeInteger(record.offset) && record.offset >= 0) parsed.offset = record.offset
    if (typeof record.contentOffset === 'number' && Number.isSafeInteger(record.contentOffset) && record.contentOffset >= 0) parsed.contentOffset = record.contentOffset
    if (record.toolArguments === true) parsed.toolArguments = true
    if (typeof record.imageIndex === 'number' && Number.isSafeInteger(record.imageIndex) && record.imageIndex >= 0) parsed.imageIndex = record.imageIndex
    return parsed
  } catch {
    return null
  }
}

function parseResult(resultJson?: string): HistorySearchResultPayload | null {
  if (!resultJson) return null
  try {
    const raw: unknown = JSON.parse(resultJson)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    if (!Array.isArray(record.messages)) return null
    const messages = record.messages.filter(
      (item): item is HistorySearchResultMessage => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    )
    const missingMessageIds = Array.isArray(record.missingMessageIds)
      ? record.missingMessageIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined
    return {
      messages,
      totalMatches: typeof record.totalMatches === 'number' && Number.isFinite(record.totalMatches) ? record.totalMatches : undefined,
      missingMessageIds,
      filename: typeof record.filename === 'string' ? record.filename : undefined,
    }
  } catch {
    return null
  }
}

function roleLabel(role?: string): string {
  switch (role) {
    case 'user': return '用户消息'
    case 'assistant': return '助手回复'
    case 'tool': return '工具结果'
    case 'system': return '系统消息'
    default: return '历史消息'
  }
}

function sourceLabel(message: HistorySearchResultMessage): string {
  const toolName = typeof message.toolName === 'string' && message.toolName.trim() ? message.toolName.trim() : undefined
  if (message.contentSource === 'tool_arguments') {
    return toolName ? `${toolDisplayName(toolName)}原始参数` : '工具原始参数'
  }
  if (toolName) {
    const label = toolDisplayName(toolName)
    return message.role === 'tool' ? `${label}结果` : label
  }
  return roleLabel(message.role)
}

function charRangeLabel(message: HistorySearchResultMessage): string {
  const offset = typeof message.contentOffset === 'number' && message.contentOffset >= 0 ? message.contentOffset : undefined
  const total = typeof message.contentChars === 'number' && message.contentChars >= 0 ? message.contentChars : undefined
  const length = typeof message.content === 'string' ? message.content.length : undefined
  const hasNext = typeof message.nextContentOffset === 'number'
  if (offset !== undefined && total !== undefined && length !== undefined) {
    if (total === 0) return '0 字'
    const end = Math.min(total, offset + length)
    if (offset === 0 && !hasNext && end >= total) return `共 ${formatNumber(total)} 字`
    if (!hasNext && end >= total) return `${formatNumber(offset)}–${formatNumber(end)} / ${formatNumber(total)} 字（尾页）`
    return `${formatNumber(offset)}–${formatNumber(end)} / ${formatNumber(total)} 字`
  }
  if (offset !== undefined && offset > 0) return `从 ${formatNumber(offset)} 字起`
  return ''
}

function formatMessageDetailLine(message: HistorySearchResultMessage): string {
  const id = typeof message.messageId === 'string' && message.messageId.trim() ? message.messageId.trim() : '未知 ID'
  const range = charRangeLabel(message)
  const next = typeof message.nextContentOffset === 'number' ? `（下一页 ${formatNumber(message.nextContentOffset)}）` : ''
  return `- ${sourceLabel(message)} [${id}]${range ? ` · ${range}` : ''}${next}`
}

/** Parameter-only summary for streaming states, exports, and secondary views. */
export function historySearchArgsSummary(argsJson: string, full = false): string {
  const args = parseArgs(argsJson)
  if (!args) return ''
  if (args.query) {
    const offsetPart = args.offset && args.offset > 0 ? ` · 第 ${formatNumber(args.offset + 1)} 条起` : ''
    const text = `"${args.query}"${offsetPart}`
    return full ? text : clampCompact(text)
  }
  if (args.messageIds && args.messageIds.length > 0) {
    const header = `${args.messageIds.length} 条历史消息`
    if (!full) return header
    return `${header}\n${args.messageIds.map(id => `- ${id}`).join('\n')}`
  }
  if (args.messageId) {
    const prefix = args.toolArguments
      ? '原始参数'
      : args.imageIndex !== undefined
        ? `原图 #${args.imageIndex}`
        : '历史消息'
    const idPart = full ? args.messageId : shortMessageId(args.messageId)
    const offsetPart = args.contentOffset && args.contentOffset > 0 ? `从 ${formatNumber(args.contentOffset)} 字起` : ''
    const text = [prefix, idPart, offsetPart].filter(Boolean).join(' · ')
    return full ? text : clampCompact(text)
  }
  return ''
}

/**
 * Human-readable source and pagination summary for `search_history`.
 * Uses settled tool receipts when available, and degrades cleanly to argument-only
 * summaries during streaming or for older receipts without `toolName`.
 */
export function historySearchSummary(tool: HistorySearchToolLike, full = false): string {
  const args = parseArgs(tool.args)
  const result = parseResult(tool.result)
  if (!result) return historySearchArgsSummary(tool.args, full)

  if (args?.query) {
    const total = result.totalMatches ?? result.messages.length
    const offsetPart = args.offset && args.offset > 0 ? `（第 ${formatNumber(args.offset + 1)} 条起）` : ''
    const header = `"${args.query}" · 命中 ${formatNumber(total)} 条${offsetPart}`
    if (!full || result.messages.length === 0) return full ? header : clampCompact(header)
    return `${header}\n${result.messages.map(formatMessageDetailLine).join('\n')}`
  }

  if (args?.imageIndex !== undefined) {
    const message = result.messages[0]
    const label = message ? `${sourceLabel(message)}原图 #${args.imageIndex}` : `原图 #${args.imageIndex}`
    const id = message?.messageId ?? args.messageId
    if (!full) {
      return clampCompact([label, id ? shortMessageId(id) : ''].filter(Boolean).join(' · '))
    }
    return [
      label,
      id ? `消息 ID：${id}` : '',
      result.filename ? `图片：${result.filename}` : '',
    ].filter(Boolean).join('\n')
  }

  const missing = result.missingMessageIds ?? []
  const isBatch = Boolean(args?.messageIds && args.messageIds.length > 0) || result.messages.length > 1 || missing.length > 0
  if (isBatch) {
    if (result.messages.length === 0 && missing.length > 0) {
      const header = `未命中 ${missing.length} 条历史`
      return full ? `${header}\n未命中：${missing.join(', ')}` : header
    }
    const uniqueSources = [...new Set(result.messages.map(sourceLabel))]
    const sourcePreview = uniqueSources.length <= 2
      ? uniqueSources.join('、')
      : `${uniqueSources.slice(0, 2).join('、')}等`
    const returnedChars = result.messages.reduce(
      (sum, item) => sum + (typeof item.content === 'string' ? item.content.length : 0),
      0,
    )
    const hasPending = result.messages.some(item => typeof item.nextContentOffset === 'number')
    const base = `${result.messages.length} 条历史${sourcePreview ? `（${sourcePreview}）` : ''}`
    const header = [
      base,
      returnedChars > 0 ? `共 ${formatNumber(returnedChars)} 字` : '',
      hasPending ? '含待续页' : '',
      missing.length > 0 ? `缺失 ${missing.length} 条` : '',
    ].filter(Boolean).join(' · ')
    if (!full) return clampCompact(header)
    return [
      header,
      ...result.messages.map(formatMessageDetailLine),
      missing.length > 0 ? `未命中：${missing.join(', ')}` : '',
    ].filter(Boolean).join('\n')
  }

  const message = result.messages[0]
  if (!message) {
    if (args?.messageId) {
      const text = `未找到历史消息 · ${full ? args.messageId : shortMessageId(args.messageId)}`
      return full ? text : clampCompact(text)
    }
    return historySearchArgsSummary(tool.args, full)
  }

  const label = sourceLabel(message)
  const id = message.messageId ?? args?.messageId
  const range = charRangeLabel(message)
  if (!full) {
    return clampCompact([label, id ? shortMessageId(id) : '', range].filter(Boolean).join(' · '))
  }
  return [
    [label, range].filter(Boolean).join(' · '),
    id ? `消息 ID：${id}` : '',
    typeof message.nextContentOffset === 'number' ? `下一页字符起点：${formatNumber(message.nextContentOffset)}` : '',
  ].filter(Boolean).join('\n')
}
