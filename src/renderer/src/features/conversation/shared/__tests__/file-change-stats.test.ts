import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { EngineFileChange } from '@shared/ipc'

vi.mock('@renderer/core/app-context', () => ({ useApp: () => ({ engine: { snapshot: { mode: 'local' } } }) }))
vi.mock('../useCollapseMemory', () => ({ useCollapseMemory: () => [true, vi.fn()] }))

import { FileChangeRow } from '../../../artifacts/FileChangeRow'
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
