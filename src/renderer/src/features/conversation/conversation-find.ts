import {
  findConversationSearchTextMatches,
  type ConversationSearchCaseMode,
  type ConversationSearchHit,
  type ConversationSearchMatchMode
} from '@renderer/core/engine/conversation-search-contract'
import type { ChatMessage } from '@renderer/core/engine/useChat'

export const CONVERSATION_HIGHLIGHT_MATCH = 'conversation-search-match'
export const CONVERSATION_HIGHLIGHT_CURRENT = 'conversation-search-current'
export const CONVERSATION_HIGHLIGHT_FADING = 'conversation-search-fading'

export const CONVERSATION_JUMP_HIGHLIGHT_MS = 6000
export const CONVERSATION_JUMP_HIGHLIGHT_FADE_MS = 5400
export const MAX_VIEWPORT_HIGHLIGHT_RANGES = 500
export const MAX_MESSAGE_LOCAL_MATCHES = 128
export const MAX_SESSION_LOCAL_MATCHES = 2000

export interface ConversationFindMatchEntry {
  /** 稳定键，用于在列表增量更新时尽量保持当前聚焦项不跳动。 */
  key: string
  messageId: string
  turnId?: string
  runId?: string
  role: 'user' | 'assistant'
  /** 同条消息内第几处命中（0-based）。 */
  occurrenceIndex: number
  source: 'loaded' | 'remote'
  snippetText?: string
  createdAt?: number
}

export interface ConversationFindDisplayTurn {
  userMessageId: string
  conversationId?: string
}

export interface LoadedFindMatchResult {
  ok: true
  matches: ConversationFindMatchEntry[]
  truncated: boolean
}

export type CollectLoadedFindResult = LoadedFindMatchResult | { ok: false; message: string }

/**
 * 0ms 本地快路径：在已加载到内存的会话消息上同步匹配。
 * 复用与引擎对齐的 Smart Case 与安全正则推进逻辑。
 */
export function collectLoadedMessageFindMatches(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'content' | 'conversationId' | 'runId' | 'createdAt' | 'run' | 'historyTextRows'>[],
  query: string,
  matchMode: ConversationSearchMatchMode,
  caseMode: ConversationSearchCaseMode,
  maxTotal: number = MAX_SESSION_LOCAL_MATCHES
): CollectLoadedFindResult {
  const trimmed = query.trim()
  if (!trimmed) return { ok: true, matches: [], truncated: false }

  const matches: ConversationFindMatchEntry[] = []
  let truncated = false

  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text = message.content
    if (!text) continue
    const remaining = maxTotal - matches.length
    if (remaining <= 0) {
      truncated = true
      break
    }
    const perMessageLimit = Math.min(MAX_MESSAGE_LOCAL_MATCHES, remaining)
    const result = findConversationSearchTextMatches(text, trimmed, matchMode, caseMode, perMessageLimit)
    if (!result.ok) return result
    const turnId = message.run?.turnId ?? message.conversationId
    const runId = message.run?.runId ?? message.runId
    // Keep a remote result selected as its physical row is merged into the
    // visible assistant card. DOM occurrence indices still span the whole card.
    const rows = message.historyTextRows
    let row = 0, rowMatch = 0
    for (let occurrenceIndex = 0; occurrenceIndex < result.matches.length; occurrenceIndex++) {
      while (rows && row + 1 < rows.length && rows[row + 1].start <= result.matches[occurrenceIndex][0]) {
        row++
        rowMatch = 0
      }
      matches.push({
        key: `match:${rows?.[row]?.id ?? message.id}:${rowMatch++}`,
        messageId: message.id,
        ...(turnId ? { turnId } : {}),
        ...(runId ? { runId } : {}),
        role: message.role,
        occurrenceIndex,
        source: 'loaded',
        createdAt: message.createdAt
      })
    }
    if (result.matches.length >= perMessageLimit && matches.length >= maxTotal) {
      truncated = true
      break
    }
  }

  return { ok: true, matches, truncated }
}

function resolveTurnOrder(
  entry: { messageId: string; turnId?: string },
  displayTurns?: readonly ConversationFindDisplayTurn[]
): number {
  if (!displayTurns?.length) return -1
  for (let index = 0; index < displayTurns.length; index++) {
    const turn = displayTurns[index]
    if (turn.userMessageId === entry.messageId) return index
    if (entry.turnId && (turn.conversationId === entry.turnId || turn.userMessageId === entry.turnId)) return index
  }
  return -1
}

/**
 * 将后台单会话流式补全到的「未加载历史轮次」命中与本地已加载命中合并。
 * 已加载的消息始终以本地同步匹配结果为准（避免重复与偏移偏差），
 * 未加载的历史轮次优先按 displayTurns 顺序、其次按时间戳自然插到前面。
 */
export function mergeRemoteSessionFindMatches(
  loadedMatches: readonly ConversationFindMatchEntry[],
  loadedMessages: readonly Pick<ChatMessage, 'id' | 'run' | 'content' | 'deferredContent' | 'historyTextRows'>[],
  remoteHits: readonly ConversationSearchHit[],
  displayTurns?: readonly ConversationFindDisplayTurn[]
): ConversationFindMatchEntry[] {
  if (!remoteHits.length) return [...loadedMatches]

  const loadedIds = new Set<string>()
  for (const msg of loadedMessages) {
    // A deferred message may already have a mounted row while its real body
    // is still absent from ChatMessage.content. Keep remote hits for it;
    // otherwise the search backend result would be discarded as "loaded" and
    // the user would see 0/0 even though MessageContent later renders the body.
    const bodyIsSearchable = !msg.deferredContent || Boolean(msg.content.trim())
    if (!bodyIsSearchable) continue
    loadedIds.add(msg.id)
    for (const row of msg.historyTextRows ?? []) loadedIds.add(row.id)
  }

  const remoteEntries: ConversationFindMatchEntry[] = []
  const seenRemoteMessages = new Set<string>()

  for (const hit of remoteHits) {
    for (const snippet of hit.snippets) {
      const messageId = snippet.messageId ?? hit.messageId
      if (!messageId || loadedIds.has(messageId) || seenRemoteMessages.has(messageId)) continue
      seenRemoteMessages.add(messageId)
      const role = snippet.role ?? hit.role ?? 'assistant'
      const turnId = snippet.turnId ?? hit.turnId
      const runId = snippet.runId ?? hit.runId
      const occurrenceCount = Math.max(1, snippet.matchRanges?.length ?? 1)
      for (let occurrenceIndex = 0; occurrenceIndex < occurrenceCount; occurrenceIndex++) {
        remoteEntries.push({
          key: `match:${messageId}:${occurrenceIndex}`,
          messageId,
          ...(turnId ? { turnId } : {}),
          ...(runId ? { runId } : {}),
          role,
          occurrenceIndex,
          source: 'remote',
          snippetText: snippet.text,
          createdAt: snippet.createdAt ?? hit.timestamp
        })
      }
    }
  }

  if (!remoteEntries.length) return [...loadedMatches]

  const combined = [...remoteEntries, ...loadedMatches].map((entry, index) => ({
    entry,
    index,
    turnOrder: resolveTurnOrder(entry, displayTurns)
  }))

  combined.sort((a, b) => {
    if (a.turnOrder >= 0 && b.turnOrder >= 0 && a.turnOrder !== b.turnOrder) {
      return a.turnOrder - b.turnOrder
    }
    const timeA = a.entry.createdAt
    const timeB = b.entry.createdAt
    if (typeof timeA === 'number' && typeof timeB === 'number' && timeA !== timeB) {
      return timeA - timeB
    }
    if (a.entry.source !== b.entry.source) {
      return a.entry.source === 'remote' ? -1 : 1
    }
    return a.index - b.index
  })

  return combined.map(item => item.entry)
}

/**
 * 同一条长消息有多处命中且点击了特定 snippet 时，选出上下文最贴合 snippetText 的那处命中。
 * 优先比对紧邻命中位置前后小窗口的贴合度，避免同一段落内多处命中因大窗口互相覆盖而误选首处。
 */
export function pickBestOccurrenceIndexForSnippet(
  occurrences: readonly { blockText: string; start: number; end: number }[],
  snippetText?: string
): number {
  if (occurrences.length <= 1 || !snippetText) return 0
  const normalizedSnippet = snippetText.replace(/^…|…$/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (normalizedSnippet.length < 4) return 0

  let bestIndex = 0
  let bestScore = -1
  for (let index = 0; index < occurrences.length; index++) {
    const item = occurrences[index]
    const needle = item.blockText.slice(item.start, item.end).replace(/\s+/g, ' ').toLowerCase()
    const leftRaw = item.blockText.slice(Math.max(0, item.start - 28), item.start).replace(/\s+/g, ' ').toLowerCase()
    const rightRaw = item.blockText.slice(item.end, Math.min(item.blockText.length, item.end + 28)).replace(/\s+/g, ' ').toLowerCase()
    const tightContext = `${leftRaw}${needle}${rightRaw}`.trim()
    let score = 0

    if (tightContext && (normalizedSnippet.includes(tightContext) || tightContext.includes(normalizedSnippet))) {
      score += 1000 + tightContext.length
    }
    const leftProbe = `${leftRaw.slice(-14)}${needle}`.trim()
    const rightProbe = `${needle}${rightRaw.slice(0, 14)}`.trim()
    if (leftProbe.length > needle.length && normalizedSnippet.includes(leftProbe)) {
      score += 200 + leftProbe.length * 4
    }
    if (rightProbe.length > needle.length && normalizedSnippet.includes(rightProbe)) {
      score += 200 + rightProbe.length * 4
    }

    // 紧邻词元重合加权，兼顾中英文短句。
    const localTokens = `${leftRaw} ${rightRaw}`.trim().split(/\s+/).filter(token => token.length >= 2)
    for (const token of localTokens) {
      if (normalizedSnippet.includes(token)) score += token.length
    }

    if (score > bestScore) {
      bestScore = score
      bestIndex = index
    }
  }
  return bestIndex
}

export interface FindShortcutContext {
  active: boolean
  hasTopOverlay: boolean
  insideWorkspacePane: boolean
  insideCodeOrTerminal: boolean
  insideDialog: boolean
  insideIgnored: boolean
}

/**
 * 判断 `Ctrl/Cmd+F` 是否应由单会话查找条接管。
 * 保持右侧代码编辑器（Monaco）、终端（xterm）、工作区面板与模态弹窗的查找独立不冲突。
 */
export function shouldHandleConversationFindShortcut(ctx: FindShortcutContext): boolean {
  if (!ctx.active) return false
  if (ctx.hasTopOverlay) return false
  if (ctx.insideDialog || ctx.insideIgnored) return false
  if (ctx.insideWorkspacePane || ctx.insideCodeOrTerminal) return false
  return true
}

// ── DOM Range extraction & CSS Custom Highlight API ──────────────────────────

export interface DomTextMatch {
  range: Range
  blockText: string
  start: number
  end: number
}

const EXCLUDED_DOM_SELECTOR = [
  '[data-message-id]',
  '.work-message__actions',
  '.work-message__user-controls',
  '.work-message__reply-actions',
  '.work-message__process-bar',
  '.work-process-section__bar',
  '.work-message__attachments',
  '.work-message__peer-meta',
  '.work-message__processing',
  '.work-fork-branch',
  '.code-block__header',
  '.md-code__header',
  '[aria-hidden="true"]',
  '[hidden]',
  'button',
  'script',
  'style'
].join(', ')

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
  'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE',
  'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
])

interface TextSegmentRun {
  node: Text
  start: number
  end: number
}

function findBlockAncestor(node: Node, root: HTMLElement): HTMLElement {
  let current: HTMLElement | null = node.parentElement
  while (current && current !== root) {
    if (BLOCK_TAGS.has(current.tagName)) return current
    current = current.parentElement
  }
  return root
}

function isHiddenOrExcluded(element: HTMLElement, root: HTMLElement): boolean {
  let current: HTMLElement | null = element
  while (current && current !== root) {
    if (current.matches(EXCLUDED_DOM_SELECTOR)) return true
    if (current.dataset.motionState === 'closing') return true
    current = current.parentElement
  }
  return false
}

function collectMessageContentRoots(messageElement: HTMLElement): HTMLElement[] {
  const roots = Array.from(
    messageElement.querySelectorAll<HTMLElement>(
      '.message__bubble, .work-message__answer, .work-message__body, .work-message__peer-body, .work-message__process-note'
    )
  ).filter(node => {
    // 补充和协作消息嵌套在回复内，但有各自独立的命中序号。
    if (node.closest('[data-message-id]') !== messageElement && messageElement.hasAttribute('data-message-id')) return false
    // 若过程面板已收起（父级被 hidden / closing），跳过其中隐藏文本。
    const processContainer = node.closest<HTMLElement>('.work-message__process')
    if (processContainer && (processContainer.hidden || processContainer.dataset.motionState === 'closing')) {
      return false
    }
    return true
  })
  return roots.length ? roots : [messageElement]
}

function buildRangeFromRuns(
  doc: Document,
  runs: readonly TextSegmentRun[],
  startOffset: number,
  endOffset: number
): Range | null {
  let startNode: Text | null = null
  let startPos = 0
  let endNode: Text | null = null
  let endPos = 0

  for (const run of runs) {
    if (!startNode && startOffset >= run.start && startOffset < run.end) {
      startNode = run.node
      startPos = startOffset - run.start
    }
    if (endOffset > run.start && endOffset <= run.end) {
      endNode = run.node
      endPos = endOffset - run.start
      break
    }
  }
  if (!startNode || !endNode) return null
  try {
    const range = doc.createRange()
    range.setStart(startNode, startPos)
    range.setEnd(endNode, endPos)
    return range
  } catch {
    return null
  }
}

/**
 * 在已挂载的消息 DOM 节点内遍历可见文本节点并构建匹配 Range。
 * 同一块级元素内跨行内标签（如 `<code>` / `<strong>` / `<a>`）的命中会自动拼接匹配并生成连续 Range。
 */
export function collectMessageDomMatches(
  messageElement: HTMLElement,
  query: string,
  matchMode: ConversationSearchMatchMode,
  caseMode: ConversationSearchCaseMode,
  maxMatches: number = MAX_MESSAGE_LOCAL_MATCHES
): DomTextMatch[] {
  const trimmed = query.trim()
  if (!trimmed || maxMatches <= 0) return []
  const doc = messageElement.ownerDocument
  if (!doc) return []

  const results: DomTextMatch[] = []
  const contentRoots = collectMessageContentRoots(messageElement)

  for (const root of contentRoots) {
    if (results.length >= maxMatches) break
    const blocks = new Map<HTMLElement, { text: string; runs: TextSegmentRun[] }>()
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      const textNode = current as Text
      const value = textNode.nodeValue
      const parent = textNode.parentElement
      if (value && value.length > 0 && parent && !isHiddenOrExcluded(parent, root)) {
        const block = findBlockAncestor(textNode, root)
        let bucket = blocks.get(block)
        if (!bucket) {
          bucket = { text: '', runs: [] }
          blocks.set(block, bucket)
        }
        const start = bucket.text.length
        bucket.text += value
        bucket.runs.push({ node: textNode, start, end: bucket.text.length })
      }
      current = walker.nextNode()
    }

    for (const bucket of blocks.values()) {
      if (results.length >= maxMatches) break
      const remaining = maxMatches - results.length
      const matched = findConversationSearchTextMatches(bucket.text, trimmed, matchMode, caseMode, remaining)
      if (!matched.ok) return []
      for (const [start, end] of matched.matches) {
        const range = buildRangeFromRuns(doc, bucket.runs, start, end)
        if (!range) continue
        results.push({ range, blockText: bucket.text, start, end })
        if (results.length >= maxMatches) break
      }
    }
  }

  return results
}

type HighlightRegistryLike = {
  set(name: string, highlight: unknown): void
  delete(name: string): boolean
}

function getCssHighlights(): HighlightRegistryLike | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights
  return registry ?? null
}

function createHighlight(ranges: readonly Range[]): unknown | null {
  const Ctor = (globalThis as unknown as { Highlight?: new (...items: Range[]) => unknown }).Highlight
  if (typeof Ctor !== 'function') return null
  return new Ctor(...ranges)
}

export function clearConversationHighlights(): void {
  const registry = getCssHighlights()
  if (!registry) return
  registry.delete(CONVERSATION_HIGHLIGHT_MATCH)
  registry.delete(CONVERSATION_HIGHLIGHT_CURRENT)
  registry.delete(CONVERSATION_HIGHLIGHT_FADING)
}

/**
 * 通过浏览器原生 CSS Custom Highlight API 渲染词级高亮，不修改任何 Markdown DOM 节点。
 */
export function applyConversationHighlights(
  allRanges: readonly Range[],
  currentRange: Range | null,
  options?: { fading?: boolean }
): boolean {
  const registry = getCssHighlights()
  if (!registry) return false

  registry.delete(CONVERSATION_HIGHLIGHT_MATCH)
  registry.delete(CONVERSATION_HIGHLIGHT_CURRENT)
  registry.delete(CONVERSATION_HIGHLIGHT_FADING)

  if (!allRanges.length && !currentRange) return true

  const capped = allRanges.slice(0, MAX_VIEWPORT_HIGHLIGHT_RANGES)
  if (options?.fading) {
    const fadingRanges = currentRange && !capped.includes(currentRange)
      ? [...capped, currentRange]
      : capped
    const highlight = createHighlight(fadingRanges)
    if (highlight) registry.set(CONVERSATION_HIGHLIGHT_FADING, highlight)
    return Boolean(highlight)
  }

  const normalRanges = currentRange ? capped.filter(item => item !== currentRange) : capped
  if (normalRanges.length) {
    const matchHighlight = createHighlight(normalRanges)
    if (matchHighlight) registry.set(CONVERSATION_HIGHLIGHT_MATCH, matchHighlight)
  }
  if (currentRange) {
    const currentHighlight = createHighlight([currentRange])
    if (currentHighlight) registry.set(CONVERSATION_HIGHLIGHT_CURRENT, currentHighlight)
  }
  return true
}

/**
 * Markdown 源码命中不一定对应可见文本（例如链接地址）。此时定位到消息本身，
 * 不伪造词级高亮，也不能跳过过程内的滚动区域。
 */
export function scrollFindTargetIntoView(container: HTMLElement, message: HTMLElement, range?: Range): boolean {
  let target: Range | HTMLElement = range ?? message
  let rect = target.getBoundingClientRect()
  if (range && !rect.width && !rect.height) {
    target = message
    rect = message.getBoundingClientRect()
  }
  if (!rect.width && !rect.height) return false
  const element = target instanceof Range ? target.startContainer.parentElement : target
  // 先暂停过程跟随与位置恢复，从内向外定位，再用更新后的坐标滚动会话。
  for (let viewport = element?.closest<HTMLElement>('[data-process-scroll]');
    viewport && container.contains(viewport);
    viewport = viewport.parentElement?.closest<HTMLElement>('[data-process-scroll]')) {
    viewport.dispatchEvent(new Event('work-process-inspect'))
    viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top - viewport.clientHeight * 0.28
    rect = target.getBoundingClientRect()
  }
  const containerRect = container.getBoundingClientRect()
  const offset = Math.max(56, Math.min(container.clientHeight * 0.28, 160))
  const targetTop = container.scrollTop + rect.top - containerRect.top - offset
  container.scrollTop = Math.max(0, targetTop)
  return true
}

export function detectFindShortcutContext(target: EventTarget | null, active: boolean, hasTopOverlay: boolean): FindShortcutContext {
  const element = target instanceof Element ? target : null
  return {
    active,
    hasTopOverlay,
    insideWorkspacePane: Boolean(element?.closest('.work-workspace')),
    insideCodeOrTerminal: Boolean(element?.closest('.monaco-editor, .xterm, .terminal-panel')),
    insideDialog: Boolean(element?.closest('[role="dialog"], [aria-modal="true"]')),
    insideIgnored: Boolean(element?.closest('[data-find-ignore="true"]'))
  }
}
