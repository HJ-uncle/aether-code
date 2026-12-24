import { expect, test } from 'vitest'
import { collectLoadedMessageFindMatches, mergeRemoteSessionFindMatches } from '../conversation-find'
import { replayMessages } from '../../../core/engine/chat-history'
import { findMessageIndexForReveal } from '../../sessions/conversation-fork'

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


test('retains the physical hit key and targets the right occurrence after merging assistant rows', () => {
  const messages = replayMessages([
    { id: 'user', role: 'user', content: 'question' },
    { id: 'one', role: 'assistant', content: 'needle' },
    { id: 'two', role: 'assistant', content: 'needle and needle' }
  ])
  const snippets = [{ messageId: 'two', role: 'assistant' as const, text: 'needle', matchRanges: [[0, 6] as [number, number]] }]
  const hits = [{ sessionId: 'fixture', messageId: 'two', role: 'assistant' as const, snippets }]
  const [remote] = mergeRemoteSessionFindMatches([], [], hits)
  const local = collectLoadedMessageFindMatches(messages, 'needle', 'literal', 'smart')
  if (!local.ok) throw new Error(local.message)
  const matches = mergeRemoteSessionFindMatches(local.matches, messages, hits)
  expect(matches).toHaveLength(3)
  expect(matches[1]).toMatchObject({ key: remote.key, messageId: 'one', occurrenceIndex: 1, source: 'loaded' })
  expect(findMessageIndexForReveal(messages, { messageId: 'two', role: 'assistant' })).toBe(1)
  expect(findMessageIndexForReveal(messages, { messageId: 'two', role: 'user' })).toBe(-1)
})
