import { describe, expect, it } from 'vitest'
import { getActiveNoteModelContext, insertNote, registerNoteTarget } from '../insert'

describe('notes insert target registry', () => {
  it('falls back to an earlier visible target when a later target is hidden or unmounted', () => {
    const received: string[] = []
    const unregisterVisible = registerNoteTarget(text => {
      received.push(text)
      return { ok: true }
    })
    const unregisterHidden = registerNoteTarget(() => ({ ok: false }))
    try {
      expect(insertNote('hello')).toEqual({ ok: true })
      expect(received).toEqual(['hello'])
      unregisterHidden()
      expect(insertNote('world')).toEqual({ ok: true })
      expect(received).toEqual(['hello', 'world'])
    } finally {
      unregisterHidden()
      unregisterVisible()
    }
  })

  it('preserves explicit failure reasons instead of falling back to the generic unopened prompt', () => {
    const unregister = registerNoteTarget(() => ({ ok: false, reason: '附件正在添加，请稍候再插入。' }))
    try {
      expect(insertNote('memo')).toEqual({ ok: false, reason: '附件正在添加，请稍候再插入。' })
    } finally {
      unregister()
    }
  })

  it('reads model context from the latest visible registered composer target', () => {
    const unregisterVisible = registerNoteTarget(() => ({ ok: true }), {
      getModelContext: () => ({ modelId: 'gemini-4-neon', defaultModelId: 'deepseek-chat' })
    })
    const unregisterHidden = registerNoteTarget(() => ({ ok: false }), {
      getModelContext: () => null
    })
    try {
      expect(getActiveNoteModelContext()).toEqual({ modelId: 'gemini-4-neon', defaultModelId: 'deepseek-chat' })
    } finally {
      unregisterHidden()
      unregisterVisible()
    }
    expect(getActiveNoteModelContext()).toBeNull()
  })
})
