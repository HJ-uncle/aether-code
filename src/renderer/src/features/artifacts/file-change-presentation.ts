import type { EngineFileChange } from '@shared/ipc'
import { previewKindFor } from '../../core/editor/preview'
import { documentKindFor } from '../documents/document-kind'
import { computeLineDiff, diffForDeletedFile, diffForNewFile, diffStats, type DiffStats } from '../conversation/shared/diff'
import { summarizeFileChangeSegments } from './turn-file-changes'

export function sessionFileIsNew(change: EngineFileChange): boolean {
  // Binary receipts omit text snapshots, but their byte versions still prove
  // whether a file existed. Snapshot truncation must not hide a new file.
  return change.kind === 'write' && (change.isNew ?? (change.oldHash === 'missing' ||
    (!change.deferredContent && change.oldContent === null && !change.truncated && !change.oldHash)))
}

export function sessionFileChangeCode(change: EngineFileChange): 'U' | 'M' | 'D' {
  return change.kind === 'delete' ? 'D' : sessionFileIsNew(change) ? 'U' : 'M'
}

/** Share the real preview registry; adding a renderer also enables it here. */
export function sessionFilePrefersPreview(path: string): boolean {
  return previewKindFor(path) !== 'hex' || documentKindFor(path) !== null
}

/** Missing snapshots are unknown counts; an actual empty file still has zero lines. */
export function sessionFileChangeStats(change: EngineFileChange): DiffStats | null {
  if (change.deferredContent || sessionFilePrefersPreview(change.path) || change.truncated) return null
  if (change.kind === 'delete') return typeof change.oldContent === 'string' ? diffStats(diffForDeletedFile(change.oldContent)) : null
  if (typeof change.newContent !== 'string') return null
  if (sessionFileIsNew(change)) return diffStats(diffForNewFile(change.newContent))
  if (typeof change.oldContent !== 'string') return null
  return diffStats(computeLineDiff(change.oldContent, change.newContent))
}

/** Net line stats for a single file's edits within a turn; only discontinuous
 * segments are summed, and any unknown segment yields null. */
export function sessionNetFileChangeStats(records: readonly EngineFileChange[], root?: string | null): DiffStats | null {
  const active = records.filter(change => change.status !== 'reverted')
  if (!active.length) return null
  if (active.length === 1) return sessionFileChangeStats(active[0])
  const segments = summarizeFileChangeSegments(active, root)
  if (!segments.length) return null
  let added = 0, removed = 0, approximate = false
  for (const segment of segments) {
    const firstId = segment.changeIds?.[0]
    const first = firstId ? active.find(item => item.id === firstId) : undefined
    const candidate = segment.kind === 'write' && segment.oldContent === null && first && sessionFileIsNew(first)
      ? { ...segment, isNew: true } : segment
    const next = sessionFileChangeStats(candidate)
    if (!next) return null
    added += next.added
    removed += next.removed
    approximate = approximate || next.approximate
  }
  return { added, removed, approximate }
}
