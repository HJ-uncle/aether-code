import type { GitHunk } from '@shared/git-types'

export type PreviewChangeRange = { start: number; end: number; kind: 'added' | 'modified' | 'deleted-before' | 'deleted-after' }

export const BLOCK_MINIMAP_LINE_THRESHOLD = 2000
export const BLOCK_MINIMAP_CHAR_THRESHOLD = 150 * 1024
export const DEGRADE_PREVIEW_SAMPLE_LINES = 20
export const DEGRADE_PREVIEW_LINE_LENGTH = 4000
export const DEGRADE_PREVIEW_MAX_CHARS = 1024 * 1024

export function shouldUseBlockMinimap(contentLength: number, lineCount: number): boolean {
  return lineCount > BLOCK_MINIMAP_LINE_THRESHOLD || contentLength > BLOCK_MINIMAP_CHAR_THRESHOLD
}

/** Sample only the first few lines without allocating a split array so minified
 * bundles or giant single-line JSON degrade to plaintext before tokenization. */
export function shouldDegradePreviewLanguage(content: string): boolean {
  if (content.length > DEGRADE_PREVIEW_MAX_CHARS) return true
  let offset = 0
  for (let line = 0; line < DEGRADE_PREVIEW_SAMPLE_LINES && offset < content.length; line++) {
    const nextBreak = content.indexOf('\n', offset)
    const end = nextBreak === -1 ? content.length : nextBreak
    const lineLength = end > offset && content.charCodeAt(end - 1) === 13 ? end - offset - 1 : end - offset
    if (lineLength > DEGRADE_PREVIEW_LINE_LENGTH) return true
    if (nextBreak === -1) break
    offset = nextBreak + 1
  }
  return false
}

export function nextPreviewChangeLine(
  ranges: readonly PreviewChangeRange[],
  currentLine: number,
  direction: 'next' | 'previous'
): number | null {
  if (ranges.length === 0) return null
  if (direction === 'next') {
    for (const range of ranges) {
      if (range.start > currentLine) return range.start
    }
    return ranges[0].start
  }
  for (let i = ranges.length - 1; i >= 0; i--) {
    if (ranges[i].start < currentLine) return ranges[i].start
  }
  return ranges[ranges.length - 1].start
}

export function previewChangeMinimapToken(kind: PreviewChangeRange['kind']): '--git-added' | '--git-modified' | '--git-deleted' {
  if (kind === 'added') return '--git-added'
  if (kind === 'modified') return '--git-modified'
  return '--git-deleted'
}

export function matchesDiffContent(
  diff: { newContent: string; newContentHash?: string },
  content: string,
  contentHash?: string
): boolean {
  if (diff.newContentHash) return Boolean(contentHash && diff.newContentHash === contentHash)
  return diff.newContent === content
}

/** Git context lines end a change run. A pure deletion is drawn at the
 * boundary between surviving lines rather than coloring an unchanged line. */
export function previewChangeRanges(hunks: readonly GitHunk[], lineCount: number): PreviewChangeRange[] {
  const ranges: PreviewChangeRange[] = []
  for (const hunk of hunks) {
    let next = hunk.newStart + (hunk.newLines === 0 ? 1 : 0)
    let first = 0, last = 0, deleted = false
    const flush = (): void => {
      if (first > 0 && last <= lineCount) ranges.push({ start: first, end: last, kind: deleted ? 'modified' : 'added' })
      else if (!first && deleted) {
        const line = Math.max(1, Math.min(lineCount, next))
        ranges.push({ start: line, end: line, kind: next > lineCount ? 'deleted-after' : 'deleted-before' })
      }
      first = last = 0
      deleted = false
    }
    for (const row of hunk.lines) {
      if (row.type === 'delete') { deleted = true; continue }
      if (row.type === 'context') flush()
      if (row.newLineNumber === null) continue
      if (row.type === 'add') { first ||= row.newLineNumber; last = row.newLineNumber }
      next = row.newLineNumber + 1
    }
    flush()
  }
  return ranges
}
