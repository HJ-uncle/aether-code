import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_STASHED_DRAFTS,
  addStashedDraft,
  clearStashedDrafts,
  hasStashableDraftContent,
  insertStashedDraftAt,
  listStashedDrafts,
  removeStashedDraft,
  resetDraftStashCacheForTests,
  stashedDraftPreview
} from './draft-stash'

const memory = new Map<string, string>()

function installLocalStorageMock(): void {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => { memory.set(key, value) },
      removeItem: (key: string) => { memory.delete(key) },
      clear: () => { memory.clear() }
    }
  })
}

describe('draft-stash', () => {
  beforeEach(() => {
    memory.clear()
    installLocalStorageMock()
    resetDraftStashCacheForTests()
  })

  it('stores multiple drafts per session in newest-first order and isolates sessions', () => {
    const first = addStashedDraft('engine-a', 'task-1', {
      text: '第一条草稿',
      mentions: [],
      attachments: [],
      source: 'composer'
    })
    const second = addStashedDraft('engine-a', 'task-1', {
      text: '第二条草稿',
      mentions: [],
      attachments: [{ path: '/tmp/a.png', name: 'a.png', type: 'image/png', size: 120 }],
      source: 'queue',
      fromQueueSnapshot: true
    })
    addStashedDraft('engine-a', 'task-2', {
      text: '别的会话',
      mentions: [],
      attachments: []
    })

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(listStashedDrafts('engine-a', 'task-1').map(item => item.text)).toEqual(['第二条草稿', '第一条草稿'])
    expect(listStashedDrafts('engine-a', 'task-1')[0]?.fromQueueSnapshot).toBe(true)
    expect(listStashedDrafts('engine-a', 'task-2').map(item => item.text)).toEqual(['别的会话'])
    expect(listStashedDrafts('engine-a', null)).toEqual([])
  })

  it('persists across cache resets and ignores empty drafts', () => {
    expect(addStashedDraft('engine-a', 'task-1', { text: '   ', mentions: [], attachments: [] })).toBeNull()
    addStashedDraft('engine-a', 'task-1', {
      text: '重启后保留',
      mentions: [],
      attachments: [{ path: '/tmp/b.png', name: 'b.png', type: 'image/png', size: 256 }]
    })
    resetDraftStashCacheForTests()
    const reloaded = listStashedDrafts('engine-a', 'task-1')
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0]?.text).toBe('重启后保留')
    expect(reloaded[0]?.attachments).toHaveLength(1)
  })

  it('supports remove + positional undo insert and clear', () => {
    const a = addStashedDraft('engine-a', 'task-1', { text: 'A', mentions: [], attachments: [] })!
    const b = addStashedDraft('engine-a', 'task-1', { text: 'B', mentions: [], attachments: [] })!
    const c = addStashedDraft('engine-a', 'task-1', { text: 'C', mentions: [], attachments: [] })!

    const removed = removeStashedDraft('engine-a', 'task-1', b.id)
    expect(removed?.index).toBe(1)
    expect(listStashedDrafts('engine-a', 'task-1').map(i => i.text)).toEqual(['C', 'A'])

    insertStashedDraftAt('engine-a', 'task-1', removed!.index, removed!.entry)
    expect(listStashedDrafts('engine-a', 'task-1').map(i => i.id)).toEqual([c.id, b.id, a.id])

    const cleared = clearStashedDrafts('engine-a', 'task-1')
    expect(cleared).toHaveLength(3)
    expect(listStashedDrafts('engine-a', 'task-1')).toEqual([])
  })

  it('caps entries per session and formats previews', () => {
    for (let i = 0; i < MAX_STASHED_DRAFTS + 5; i += 1) {
      addStashedDraft('engine-a', 'task-1', { text: `draft-${i}`, mentions: [], attachments: [] })
    }
    const list = listStashedDrafts('engine-a', 'task-1')
    expect(list).toHaveLength(MAX_STASHED_DRAFTS)
    expect(list[0]?.text).toBe(`draft-${MAX_STASHED_DRAFTS + 4}`)

    expect(hasStashableDraftContent({ text: '', mentions: [], attachments: [{ path: '/x.png', name: 'x.png', type: 'image/png', size: 1 }] })).toBe(true)
    expect(stashedDraftPreview({ text: '  hello \n world ', mentions: [], attachments: [] })).toBe('hello world')
    expect(stashedDraftPreview({ text: '', mentions: [], attachments: [{ path: '/x.png', name: 'x.png', type: 'image/png', size: 1 }] })).toBe('x.png')
    expect(stashedDraftPreview({
      text: '',
      mentions: [],
      attachments: [
        { path: '/1.png', name: '1.png', type: 'image/png', size: 1 },
        { path: '/2.png', name: '2.png', type: 'image/png', size: 1 }
      ]
    })).toBe('2 个附件')
    vi.restoreAllMocks()
  })
})
