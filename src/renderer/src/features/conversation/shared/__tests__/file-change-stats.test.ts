import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { EngineFileChange } from '@shared/ipc'

vi.mock('@renderer/core/app-context', () => ({ useApp: () => ({ engine: { snapshot: { mode: 'local' } } }) }))
vi.mock('../useCollapseMemory', () => ({ useCollapseMemory: () => [true, vi.fn()] }))

import { FileChangeRow } from '../../../artifacts/FileChangeRow'
import { sessionNetFileChangeStats } from '../../../artifacts/file-change-presentation'
import { FileChangeCard } from '../FileChangeCard'

function makeChange(overrides: Partial<EngineFileChange>): EngineFileChange {
  return {
    id: 'change-1',
    path: 'src/demo.ts',
    displayPath: 'src/demo.ts',
    kind: 'write',
    oldContent: '',
    newContent: '',
    truncated: false,
    status: 'pending',
    createdAt: 1,
    ...overrides
  }
}

describe('FileChangeRow line stat display', () => {
  it('hides -0 for new files and pure additions', () => {
    const newFileHtml = renderToStaticMarkup(createElement(FileChangeRow, {
      change: makeChange({ isNew: true, oldContent: null, newContent: 'line1\nline2\n' }),
      state: 'done'
    }))
    expect(newFileHtml).toContain('class="work-file-change-row__added">+2<')
    expect(newFileHtml).not.toContain('work-file-change-row__removed')
    expect(newFileHtml).not.toContain('-0')

    const editAddOnlyHtml = renderToStaticMarkup(createElement(FileChangeRow, {
      change: makeChange({ oldContent: 'a\n', newContent: 'a\nb\nc\n' }),
      state: 'done'
    }))
    expect(editAddOnlyHtml).toContain('class="work-file-change-row__added">+2<')
    expect(editAddOnlyHtml).not.toContain('work-file-change-row__removed')
  })

  it('hides +0 for pure deletions', () => {
    const html = renderToStaticMarkup(createElement(FileChangeRow, {
      change: makeChange({ oldContent: 'a\nb\nc\n', newContent: 'a\n' }),
      state: 'done'
    }))
    expect(html).not.toContain('work-file-change-row__added')
    expect(html).toContain('class="work-file-change-row__removed">-2<')
    expect(html).not.toContain('+0')
  })

  it('shows both + and - when lines are both added and removed', () => {
    const html = renderToStaticMarkup(createElement(FileChangeRow, {
      change: makeChange({ oldContent: 'old\n', newContent: 'new1\nnew2\n' }),
      state: 'done'
    }))
    expect(html).toContain('class="work-file-change-row__added">+2<')
    expect(html).toContain('class="work-file-change-row__removed">-1<')
  })

  it('falls back to change code instead of rendering +0 -0 when no lines changed', () => {
    const html = renderToStaticMarkup(createElement(FileChangeRow, {
      change: makeChange({ isNew: true, oldContent: null, newContent: '' }),
      state: 'done'
    }))
    expect(html).not.toContain('work-file-change-row__stats')
    expect(html).toContain('data-change-code="U"')
  })
})

describe('FileChangeCard line stat display', () => {
  it('hides -0 for pure additions and new files', () => {
    const html = renderToStaticMarkup(createElement(FileChangeCard, {
      change: makeChange({ isNew: true, oldContent: null, newContent: 'line1\nline2\n' }),
      state: 'done'
    }))
    expect(html).toContain('class="diff-card__add">+2<')
    expect(html).not.toContain('diff-card__del')
    expect(html).not.toContain('-0')
  })

  it('hides +0 for pure deletions and deleted files', () => {
    const html = renderToStaticMarkup(createElement(FileChangeCard, {
      change: makeChange({ kind: 'delete', oldContent: 'a\nb\n', newContent: null }),
      state: 'done'
    }))
    expect(html).not.toContain('diff-card__add')
    expect(html).toContain('class="diff-card__del">-2<')
    expect(html).not.toContain('+0')
  })

  it('shows both + and - when lines are both added and removed', () => {
    const html = renderToStaticMarkup(createElement(FileChangeCard, {
      change: makeChange({ oldContent: 'old\n', newContent: 'new1\nnew2\n' }),
      state: 'done'
    }))
    expect(html).toContain('class="diff-card__add">+2<')
    expect(html).toContain('class="diff-card__del">-1<')
  })

  it('omits empty stats container when both added and removed are 0', () => {
    const html = renderToStaticMarkup(createElement(FileChangeCard, {
      change: makeChange({ oldContent: 'same\n', newContent: 'same\n' }),
      state: 'done'
    }))
    expect(html).not.toContain('diff-card__stats')
    expect(html).not.toContain('+0')
    expect(html).not.toContain('-0')
  })
})

describe('sessionNetFileChangeStats', () => {
  it('computes net lines when a new file is written and then edited in the same turn', () => {
    const stats = sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, oldHash: 'missing', newHash: 'h1', isNew: true, oldContent: null, newContent: 'a\nb\nc\n' }),
      makeChange({ id: 'c2', seq: 2, oldHash: 'h1', newHash: 'h2', oldContent: 'a\nb\nc\n', newContent: 'a\nb2\nc\n' })
    ])
    expect(stats).toEqual({ added: 3, removed: 0, approximate: false })
  })

  it('collapses repeated continuous edits instead of summing intermediate churn', () => {
    const stats = sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, oldHash: 'h0', newHash: 'h1', oldContent: 'a\n', newContent: 'a\nb\n' }),
      makeChange({ id: 'c2', seq: 2, oldHash: 'h1', newHash: 'h2', oldContent: 'a\nb\n', newContent: 'a\nc\n' })
    ])
    expect(stats).toEqual({ added: 1, removed: 0, approximate: false })
  })

  it('returns zero diff when later edits restore original content', () => {
    const stats = sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, oldHash: 'h0', newHash: 'h1', oldContent: 'a\n', newContent: 'b\n' }),
      makeChange({ id: 'c2', seq: 2, oldHash: 'h1', newHash: 'h0', oldContent: 'b\n', newContent: 'a\n' })
    ])
    expect(stats).toEqual({ added: 0, removed: 0, approximate: false })
  })

  it('handles legacy single new-file receipts without oldHash or isNew', () => {
    const stats = sessionNetFileChangeStats([
      makeChange({ id: 'c1', oldContent: null, newContent: 'x\ny\n' })
    ])
    expect(stats).toEqual({ added: 2, removed: 0, approximate: false })
  })

  it('handles legacy chained new-file receipts without oldHash or isNew', () => {
    const stats = sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, oldContent: null, newContent: 'x\ny\n' }),
      makeChange({ id: 'c2', seq: 2, oldContent: 'x\ny\n', newContent: 'x\nz\n' })
    ])
    expect(stats).toEqual({ added: 2, removed: 0, approximate: false })
  })

  it('sums discontinuous segments and returns null when any segment lacks snapshots', () => {
    expect(sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, oldHash: 'h0', newHash: 'h1', oldContent: 'a\n', newContent: 'a\nb\n' }),
      makeChange({ id: 'c2', seq: 2, oldHash: 'external', newHash: 'h2', oldContent: 'x\n', newContent: 'y\n' })
    ])).toEqual({ added: 2, removed: 1, approximate: false })

    expect(sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, oldHash: 'h0', newHash: 'h1', oldContent: 'a\n', newContent: 'a\nb\n' }),
      makeChange({ id: 'c2', seq: 2, oldHash: 'h1', newHash: 'h2', deferredContent: true, oldContent: null, newContent: null })
    ])).toBeNull()
  })

  it('ignores reverted changes', () => {
    const stats = sessionNetFileChangeStats([
      makeChange({ id: 'c1', seq: 1, status: 'reverted', oldHash: 'h0', newHash: 'h1', oldContent: 'a\n', newContent: 'a\nb\n' })
    ])
    expect(stats).toBeNull()
  })
})
