import { describe, expect, it } from 'vitest'
import { rankQuickNotes, type Note } from '../../renderer/src/features/notes/useNotebook'

describe('rankQuickNotes', () => {
  it('ranks pinned first, then recently used, then newest created, filtering blank notes and capping at 5', () => {
    const notes: Note[] = [
      { id: 'blank', text: '   \n  ', pinned: true, modified: 900, created: 900, lastUsed: 900 },
      { id: 'created-old', text: 'old created', pinned: false, modified: 100, created: 100 },
      { id: 'created-new', text: 'new created', pinned: false, modified: 200, created: 500 },
      { id: 'used-old', text: 'used earlier', pinned: false, modified: 150, created: 150, lastUsed: 300 },
      { id: 'used-new', text: 'used recently', pinned: false, modified: 120, created: 120, lastUsed: 800 },
      { id: 'pin-plain', text: 'pinned plain', pinned: true, modified: 50, created: 50 },
      { id: 'pin-used', text: 'pinned used', pinned: true, modified: 40, created: 40, lastUsed: 600 },
    ]
    expect(rankQuickNotes(notes, 5).map(n => n.id)).toEqual([
      'pin-used',
      'pin-plain',
      'used-new',
      'used-old',
      'created-new',
    ])
  })
})
