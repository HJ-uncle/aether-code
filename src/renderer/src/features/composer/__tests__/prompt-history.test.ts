import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearPromptHistory,
  getPromptHistory,
  INITIAL_PROMPT_HISTORY_NAV,
  recordPromptHistory,
  stepPromptHistory
} from '../prompt-history'

describe('prompt-history (#8)', () => {
  beforeEach(() => {
    clearPromptHistory()
  })

  it('records per-session prompts, deduplicates, and caps at 20 entries', () => {
    for (let i = 1; i <= 25; i++) {
      recordPromptHistory('s1', `prompt-${i}`)
    }
    const items = getPromptHistory('s1')
    expect(items).toHaveLength(20)
    expect(items[0]).toBe('prompt-6')
    expect(items[19]).toBe('prompt-25')

    // Re-sending an older prompt moves it to the most recent slot
    recordPromptHistory('s1', 'prompt-10')
    const updated = getPromptHistory('s1')
    expect(updated).toHaveLength(20)
    expect(updated[19]).toBe('prompt-10')

    // Sessions stay isolated
    expect(getPromptHistory('s2')).toEqual([])
  })

  it('steps up and down through history and restores live draft on return', () => {
    recordPromptHistory('s1', 'first prompt')
    recordPromptHistory('s1', 'second prompt')
    recordPromptHistory('s1', 'third prompt')

    // Down at live draft does nothing
    expect(stepPromptHistory('s1', INITIAL_PROMPT_HISTORY_NAV, 'down', 'unsent')).toBeNull()

    const up1 = stepPromptHistory('s1', INITIAL_PROMPT_HISTORY_NAV, 'up', 'my wip draft')
    expect(up1).toEqual({ nav: { cursor: 2, savedDraft: 'my wip draft' }, text: 'third prompt' })

    const up2 = stepPromptHistory('s1', up1!.nav, 'up', up1!.text)
    expect(up2).toEqual({ nav: { cursor: 1, savedDraft: 'my wip draft' }, text: 'second prompt' })

    const up3 = stepPromptHistory('s1', up2!.nav, 'up', up2!.text)
    expect(up3).toEqual({ nav: { cursor: 0, savedDraft: 'my wip draft' }, text: 'first prompt' })

    // Further up at oldest returns null
    expect(stepPromptHistory('s1', up3!.nav, 'up', up3!.text)).toBeNull()

    const down1 = stepPromptHistory('s1', up3!.nav, 'down', up3!.text)
    expect(down1?.text).toBe('second prompt')
    const down2 = stepPromptHistory('s1', down1!.nav, 'down', down1!.text)
    expect(down2?.text).toBe('third prompt')
    const backToDraft = stepPromptHistory('s1', down2!.nav, 'down', down2!.text)
    expect(backToDraft).toEqual({ nav: INITIAL_PROMPT_HISTORY_NAV, text: 'my wip draft' })
  })
})
