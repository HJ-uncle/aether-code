import type { EngineRequestResult } from '@shared/ipc'
import { cacheDisplayHistory, checkDisplayHistory, type DisplayHistoryCache, type DisplayHistoryPage } from './display-history'

export class DisplayHistoryUnsupportedError extends Error {
  constructor() {
    super('当前引擎暂不支持完整对话浏览，当前显示的是可恢复记录；请更新引擎后重新加载')
    this.name = 'DisplayHistoryUnsupportedError'
  }
}

interface CompleteDisplayHistoryOptions {
  sessionId: string
  previous?: DisplayHistoryCache | null
  userMessageId?: string
  /** Opening a conversation hydrates its visible tail. Navigation, explicit
   * complete export, and an incomplete legacy snapshot may request the rest. */
  complete?: boolean
  /** Validated pages can be published immediately without weakening the
   * complete transaction's mutation checks for callers that need every body. */
  onPage?: (cache: DisplayHistoryCache) => void
  request: (anchorMessageId: string | undefined, limit: number) => Promise<EngineRequestResult<unknown>>
  current: () => boolean
}

function sameEpoch(left: DisplayHistoryPage, right: DisplayHistoryPage): boolean {
  return left.mutationRevision === right.mutationRevision && left.grouping === right.grouping
}

/** Pick the anchor for the latest missing page so complete history fills from
 * bottom to top (newest missing turns first) while keeping full `limit`-sized
 * batches without re-reading already cached turns unnecessarily. */
function pickNextMissingAnchor(
  turns: readonly { userMessageId: string }[],
  bodies: ReadonlyMap<string, unknown>,
  limit: number,
  expected?: ReadonlySet<string>
): string | undefined {
  return pickMissingAnchors(turns, bodies, limit, 1, expected)[0]
}

/** Pick up to `maxCount` non-overlapping missing page anchors from newest to oldest. */
function pickMissingAnchors(
  turns: readonly { userMessageId: string }[],
  bodies: ReadonlyMap<string, unknown>,
  limit: number,
  maxCount: number,
  expected?: ReadonlySet<string>
): string[] {
  const anchors: string[] = []
  let upperBound = turns.length - 1
  while (anchors.length < maxCount && upperBound >= 0) {
    let lastMissing = -1
    for (let index = upperBound; index >= 0; index--) {
      const id = turns[index].userMessageId
      if ((!expected || expected.has(id)) && !bodies.has(id)) {
        lastMissing = index
        break
      }
    }
    if (lastMissing < 0) break
    const windowStart = Math.max(0, lastMissing - limit + 1)
    let firstMissing = lastMissing
    for (let index = windowStart; index <= lastMissing; index++) {
      const id = turns[index].userMessageId
      if ((!expected || expected.has(id)) && !bodies.has(id)) {
        firstMissing = index
        break
      }
    }
    // Only batch additional anchors whose [firstMissing, firstMissing + limit)
    // window does not overlap with the already-selected newer anchor.
    if (anchors.length > 0 && firstMissing + limit - 1 > upperBound) break
    anchors.push(turns[firstMissing].userMessageId)
    upperBound = firstMissing - 1
  }
  return anchors
}

const HISTORY_CONCURRENCY = 3

/** Build a complete opening transcript without publishing intermediate pages.
 * Appends may extend the index during the read; a later tail refresh owns those
 * new turns, while destructive edits restart this transaction at most once. */
export async function loadCompleteDisplayHistory({ sessionId, previous, userMessageId, complete = true, onPage, request, current }: CompleteDisplayHistoryOptions):
  Promise<{ cache: DisplayHistoryCache; missingAnchor: boolean } | null> {
  const limit = 10
  let cache = previous?.sessionId === sessionId ? previous : null
  let missingAnchor = false
  for (let attempt = 0; attempt < 2; attempt++) {
    // The visible tail was just validated by the opening read. Resume a complete
    // background recovery from the latest missing page upward instead of fetching
    // the tail twice or starting from the oldest turn.
    const cached = attempt === 0 ? cache : null
    const resume = !userMessageId && complete && cached
      ? pickNextMissingAnchor(cached.page.turns, cached.bodies, limit) : undefined
    let batch: Array<string | undefined> = [attempt === 0 ? userMessageId ?? resume : undefined]
    let epoch: DisplayHistoryPage | undefined
    let wanted: ReadonlySet<string> | undefined = cached && resume
      ? new Set(cached.page.turns.map(turn => turn.userMessageId)) : undefined
    const requested = new Set<string>()
    while (true) {
      if (!current()) return null
      const results = batch.length === 1
        ? [await request(batch[0], limit)]
        : await Promise.all(batch.map(anchor => request(anchor, limit)))
      if (!current()) return null
      let restart = false
      for (let index = 0; index < batch.length; index++) {
        const anchor = batch[index]
        const result = results[index]
        if (!result.ok) {
          if (anchor && result.code === 40400) {
            if (anchor === userMessageId) missingAnchor = true
            restart = true
            break
          }
          if ([404, 405, 501, 50101].includes(result.code)) throw new DisplayHistoryUnsupportedError()
          throw new Error(result.message || '加载完整对话失败，请重试')
        }
        const page = checkDisplayHistory(result.data, anchor, limit)
        const changed = epoch ? !sameEpoch(epoch, page) : Boolean(anchor && cache && !sameEpoch(cache.page, page))
        if (!changed && wanted) {
          const indexed = new Set(page.turns.map(turn => turn.userMessageId))
          if ([...wanted].some(id => !indexed.has(id))) throw new Error('历史记录在加载期间发生变化，请重新加载')
        }
        cache = cacheDisplayHistory(sessionId, page, cache)
        if (changed) {
          restart = true
          break
        }
        if (onPage && current()) onPage(cache)
        epoch ??= page
        const expected = wanted ?? new Set(page.turns.map(turn => turn.userMessageId))
        wanted ??= expected
        if (anchor) {
          if (!cache.bodies.has(anchor)) throw new Error('完整对话记录缺少正文，请重新加载')
          requested.add(anchor)
        }
      }
      if (restart) break
      const expected = wanted!
      const nextAnchors = complete
        ? pickMissingAnchors(epoch!.turns, cache!.bodies, limit, HISTORY_CONCURRENCY, expected)
        : []
      if (!complete || nextAnchors.length === 0) {
        return { cache: cache!, missingAnchor: missingAnchor || Boolean(userMessageId && !cache!.bodies.has(userMessageId)) }
      }
      if (nextAnchors.some(anchor => requested.has(anchor))) throw new Error('完整对话记录加载没有进展，请重新加载')
      batch = nextAnchors
    }
  }
  throw new Error('历史记录在加载期间有更新，请重新加载')
}
