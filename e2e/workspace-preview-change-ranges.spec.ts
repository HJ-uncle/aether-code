// Covers Git hunk mapping for the workspace source preview without launching Electron.
import { expect, test } from '@playwright/test'
import type { GitDiffLine, GitHunk } from '../src/shared/git-types'
import {
  BLOCK_MINIMAP_CHAR_THRESHOLD,
  BLOCK_MINIMAP_LINE_THRESHOLD,
  DEGRADE_PREVIEW_LINE_LENGTH,
  matchesDiffContent,
  nextPreviewChangeLine,
  previewChangeMinimapToken,
  previewChangeRanges,
  shouldDegradePreviewLanguage,
  shouldUseBlockMinimap
} from '../src/renderer/src/features/workspace/preview-change-ranges'
import {
  PreviewDiffCache,
  PreviewModelCache
} from '../src/renderer/src/features/workspace/preview-model-cache'
import { formatUnsavedFileSummary } from '../src/renderer/src/features/workspace/unsaved-preview-guard'
import { findLocalDefinitions, rankDefinitionCandidates } from '../src/renderer/src/features/workspace/preview-definition'
import { PreviewHoverCache, findLocalHoverInfo, formatHoverMarkdown } from '../src/renderer/src/features/workspace/preview-hover'

function row(type: GitDiffLine['type'], newLineNumber: number | null): GitDiffLine {
  return { type, oldLineNumber: type === 'add' ? null : 1, newLineNumber, content: '' }
}

function hunk(newStart: number, newLines: number, ...lines: GitDiffLine[]): GitHunk {
  return { id: 'fixture', oldStart: 1, oldLines: 1, newStart, newLines, lines }
}

test('groups contiguous added lines and marks replacement runs separately', () => {
  const changes = hunk(2, 5, row('add', 2), row('add', 3), row('context', 4), row('delete', null), row('add', 5), row('context', 6))
  expect(previewChangeRanges([changes], 8)).toEqual([
    { start: 2, end: 3, kind: 'added' },
    { start: 5, end: 5, kind: 'modified' }
  ])
})

test('marks deletions at the start, between surviving lines and at EOF', () => {
  const removed = row('delete', null)
  expect(previewChangeRanges([
    hunk(0, 0, removed),
    hunk(2, 2, row('context', 2), removed, row('context', 3)),
    hunk(4, 0, removed)
  ], 4)).toEqual([
    { start: 1, end: 1, kind: 'deleted-before' },
    { start: 3, end: 3, kind: 'deleted-before' },
    { start: 4, end: 4, kind: 'deleted-after' }
  ])
})

test('unchanged source has no gutter marks', () => {
  expect(previewChangeRanges([], 1)).toEqual([])
})

test('uses block minimap only when line count or char length exceeds threshold', () => {
  expect(shouldUseBlockMinimap(1024, 100)).toBe(false)
  expect(shouldUseBlockMinimap(BLOCK_MINIMAP_CHAR_THRESHOLD, BLOCK_MINIMAP_LINE_THRESHOLD)).toBe(false)
  expect(shouldUseBlockMinimap(1024, BLOCK_MINIMAP_LINE_THRESHOLD + 1)).toBe(true)
  expect(shouldUseBlockMinimap(BLOCK_MINIMAP_CHAR_THRESHOLD + 1, 10)).toBe(true)
})

test('maps change kinds to theme tokens for minimap gutter marks', () => {
  expect(previewChangeMinimapToken('added')).toBe('--git-added')
  expect(previewChangeMinimapToken('modified')).toBe('--git-modified')
  expect(previewChangeMinimapToken('deleted-before')).toBe('--git-deleted')
  expect(previewChangeMinimapToken('deleted-after')).toBe('--git-deleted')
})

test('verifies lightweight diffs by content hash and falls back to full content', () => {
  expect(matchesDiffContent({ newContent: '', newContentHash: 'sha256:abc' }, 'new text', 'sha256:abc')).toBe(true)
  expect(matchesDiffContent({ newContent: '', newContentHash: 'sha256:abc' }, 'new text', 'sha256:def')).toBe(false)
  expect(matchesDiffContent({ newContent: '', newContentHash: 'sha256:abc' }, 'new text')).toBe(false)
  expect(matchesDiffContent({ newContent: 'same' }, 'same')).toBe(true)
  expect(matchesDiffContent({ newContent: 'old' }, 'same')).toBe(false)
})

test('evicts least recently used inactive preview models and disposes oversized ephemeral models on switch', () => {
  const disposed: string[] = []
  const cache = new PreviewModelCache<string, { top: number }>(model => disposed.push(model), {
    maxEntries: 2,
    maxTotalChars: 100,
    maxSingleChars: 20
  })
  cache.put({ key: 'a', model: 'm-a', content: '12345', language: 'ts', viewState: null }, 'a')
  cache.saveViewState('a', { top: 42 })
  cache.put({ key: 'b', model: 'm-b', content: '12345', language: 'ts', viewState: null }, 'b')
  // Touch 'a' so 'b' becomes the oldest entry.
  expect(cache.get('a')?.viewState).toEqual({ top: 42 })
  cache.put({ key: 'c', model: 'm-c', content: '12345', language: 'ts', viewState: null }, 'c')
  expect(disposed).toEqual(['m-b'])
  expect(cache.size).toBe(2)

  // Oversized file stays ephemeral and does not evict existing LRU entries.
  const big = cache.put({ key: 'big', model: 'm-big', content: 'x'.repeat(25), language: 'ts', viewState: null }, 'big')
  expect(big.ephemeral).toBe(true)
  expect(cache.size).toBe(2)
  cache.releaseEphemeral('a')
  expect(disposed).toEqual(['m-b', 'm-big'])

  cache.disposeAll()
  expect(disposed).toEqual(['m-b', 'm-big', 'm-a', 'm-c'])
  expect(cache.size).toBe(0)
})

test('caches git diff ranges within TTL and expires stale entries', () => {
  const cache = new PreviewDiffCache<{ start: number }>(2, 1000)
  cache.set('k1', [{ start: 1 }], 100)
  expect(cache.get('k1', 500)).toEqual([{ start: 1 }])
  expect(cache.get('k1', 1200)).toBeUndefined()
  cache.set('k2', [{ start: 2 }], 1200)
  cache.set('k3', [{ start: 3 }], 1300)
  cache.set('k4', [{ start: 4 }], 1400)
  expect(cache.get('k2', 1500)).toBeUndefined()
  expect(cache.get('k4', 1500)).toEqual([{ start: 4 }])
})

test('degrades minified or giant single-line files to plaintext before tokenization', () => {
  expect(shouldDegradePreviewLanguage('const a = 1\nconst b = 2\n')).toBe(false)
  expect(shouldDegradePreviewLanguage('a'.repeat(DEGRADE_PREVIEW_LINE_LENGTH))).toBe(false)
  expect(shouldDegradePreviewLanguage('a'.repeat(DEGRADE_PREVIEW_LINE_LENGTH + 1))).toBe(true)
  expect(shouldDegradePreviewLanguage(`ok\r\n${'b'.repeat(DEGRADE_PREVIEW_LINE_LENGTH + 1)}\r\n`)).toBe(true)
})

test('navigates to next and previous git change ranges with wrap-around', () => {
  const ranges = [
    { start: 5, end: 6, kind: 'added' as const },
    { start: 18, end: 20, kind: 'modified' as const },
    { start: 42, end: 42, kind: 'deleted-before' as const }
  ]
  expect(nextPreviewChangeLine([], 1, 'next')).toBeNull()
  expect(nextPreviewChangeLine(ranges, 1, 'next')).toBe(5)
  expect(nextPreviewChangeLine(ranges, 5, 'next')).toBe(18)
  expect(nextPreviewChangeLine(ranges, 42, 'next')).toBe(5)
  expect(nextPreviewChangeLine(ranges, 42, 'previous')).toBe(18)
  expect(nextPreviewChangeLine(ranges, 5, 'previous')).toBe(42)
})

test('protects dirty preview models from LRU eviction and tracks external conflicts', () => {
  const disposed: string[] = []
  const cache = new PreviewModelCache<string, null>(model => disposed.push(model), {
    maxEntries: 2,
    maxTotalChars: 100,
    maxSingleChars: 50
  })
  cache.put({ key: 'a', model: 'm-a', content: 'old-a', language: 'ts', viewState: null }, 'a')
  cache.setDirty('a', true)
  cache.put({ key: 'b', model: 'm-b', content: 'old-b', language: 'ts', viewState: null }, 'b')
  cache.put({ key: 'c', model: 'm-c', content: 'old-c', language: 'ts', viewState: null }, 'c')
  // 'a' is oldest but dirty, so 'b' is evicted instead.
  expect(disposed).toEqual(['m-b'])
  expect(cache.hasDirty()).toBe(true)
  expect(cache.dirtyEntries().map(item => item.key)).toEqual(['a'])

  cache.markConflict('a', 'modified', 'disk-a')
  expect(cache.get('a')?.conflict).toBe('modified')
  expect(cache.get('a')?.diskContent).toBe('disk-a')

  cache.markSaved('a', 'saved-a')
  expect(cache.hasDirty()).toBe(false)
  expect(cache.get('a')?.conflict).toBeNull()
  expect(cache.get('a')?.savedContent).toBe('saved-a')
})

test('formats unsaved file summaries and collapses lists longer than five items', () => {
  expect(formatUnsavedFileSummary(['a.ts', 'b.ts'])).toEqual({
    visible: ['a.ts', 'b.ts'],
    extraCount: 0,
    summary: 'a.ts、b.ts'
  })
  expect(formatUnsavedFileSummary(['1.ts', '2.ts', '3.ts', '4.ts', '5.ts', '6.ts', '7.ts'])).toEqual({
    visible: ['1.ts', '2.ts', '3.ts', '4.ts', '5.ts'],
    extraCount: 2,
    summary: '1.ts、2.ts、3.ts、4.ts、5.ts 等 7 个文件'
  })
})

test('finds local symbol definitions and ranks same-file and same-directory candidates first', () => {
  const local = findLocalDefinitions('const x = 1\nexport function runTask() {}\n', 'runTask', 'D:/repo/src/a.ts')
  expect(local).toHaveLength(1)
  expect(local[0]).toMatchObject({ path: 'D:/repo/src/a.ts', name: 'a.ts', line: 2 })

  const ranked = rankDefinitionCandidates([
    { path: 'D:/repo/other/deep/c.ts', name: 'c.ts', line: 10, column: 1 },
    { path: 'D:/repo/src/b.ts', name: 'b.ts', line: 5, column: 1 },
    { path: 'D:/repo/src/a.ts', name: 'a.ts', line: 2, column: 1 },
    { path: 'D:/repo/src/a.ts', name: 'a.ts', line: 20, column: 1 }
  ], 'D:/repo/src/a.ts', 20)
  expect(ranked.map(item => `${item.name}:${item.line}`)).toEqual(['a.ts:2', 'b.ts:5', 'c.ts:10'])
})

test('extracts local hover signatures with leading comments and expires short hover cache entries', () => {
  const source = [
    '/** Compute total price */',
    'export function calcTotal(price: number): number {',
    '  return price',
    '}'
  ].join('\n')
  const info = findLocalHoverInfo(source, 'calcTotal', 'D:/repo/src/price.ts')
  expect(info).toMatchObject({
    symbol: 'calcTotal',
    signature: 'export function calcTotal(price: number): number',
    fileName: 'price.ts',
    line: 2,
    doc: 'Compute total price'
  })
  expect(formatHoverMarkdown(info!, 'typescript')).toContain('Compute total price')

  const cache = new PreviewHoverCache({ maxEntries: 2, ttlMs: 1000 })
  cache.set('k1', 'v1', 100)
  cache.set('k2', 'v2', 100)
  cache.set('k3', 'v3', 100)
  expect(cache.get('k1', 200)).toBeUndefined()
  expect(cache.get('k2', 200)).toBe('v2')
  expect(cache.get('k2', 1200)).toBeUndefined()
})
