import { expect, test } from 'vitest'
import { mergeRemoteSessionFindMatches } from '../conversation-find'

test('keeps remote hits for mounted deferred messages until their body is hydrated', () => {
  const matches = mergeRemoteSessionFindMatches(
    [],
    [{
      id: 'assistant-1',
      content: '',
      deferredContent: { sessionId: 'session-1', messageIds: ['assistant-1'], bytes: 128 },
    }],
    [{
      sessionId: 'session-1',
      messageId: 'assistant-1',
      role: 'assistant',
      snippets: [{ text: 'answer containing KaTeX', matchRanges: [[21, 26]], messageId: 'assistant-1', role: 'assistant' }]
    }]
  )

  expect(matches).toHaveLength(1)
  expect(matches[0]).toMatchObject({ messageId: 'assistant-1', source: 'remote' })
})

test('does not duplicate a remote hit for a message whose body is already searchable locally', () => {
  const matches = mergeRemoteSessionFindMatches(
    [{ key: 'loaded:assistant-1:0', messageId: 'assistant-1', role: 'assistant', occurrenceIndex: 0, source: 'loaded' }],
    [{ id: 'assistant-1', content: 'answer containing KaTeX' }],
    [{
      sessionId: 'session-1',
      messageId: 'assistant-1',
      role: 'assistant',
      snippets: [{ text: 'answer containing KaTeX', matchRanges: [[21, 26]], messageId: 'assistant-1', role: 'assistant' }]
    }]
  )

  expect(matches).toHaveLength(1)
  expect(matches[0]?.source).toBe('loaded')
})

