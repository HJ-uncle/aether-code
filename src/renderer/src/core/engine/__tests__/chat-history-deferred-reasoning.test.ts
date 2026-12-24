import { describe, expect, it } from 'vitest'
import { replayMessages } from '../chat-history'

describe('deferred display reasoning', () => {
  it('keeps large reasoning out of the first paint and restores it on a full body page', () => {
    const deferred = replayMessages([
      { id: 'user-1', role: 'user', content: 'inspect' },
      { id: 'assistant-1', role: 'assistant', content: '', conversationId: 'turn-1',
        deferredReasoning: { sessionId: 'session-1', messageId: 'assistant-1', bytes: 12000 },
        toolCall: { id: 'call-1', name: 'list_files', args: {} } },
      { id: 'tool-1', role: 'tool', content: 'ok', toolCallId: 'call-1' },
      { id: 'assistant-2', role: 'assistant', content: 'done', conversationId: 'turn-1' },
    ], 'session-1')
    expect(deferred[0]).toMatchObject({ id: 'user-1', role: 'user' })
    expect(deferred[1]).toMatchObject({ thinking: '', deferredReasoning: { sessionId: 'session-1', messageIds: ['assistant-1'], bytes: 12000 } })

    const hydrated = replayMessages([
      { id: 'user-1', role: 'user', content: 'inspect' },
      { id: 'assistant-1', role: 'assistant', content: '', reasoningContent: 'full reasoning', conversationId: 'turn-1',
        toolCall: { id: 'call-1', name: 'list_files', args: {} } },
      { id: 'tool-1', role: 'tool', content: 'ok', toolCallId: 'call-1' },
      { id: 'assistant-2', role: 'assistant', content: 'done', conversationId: 'turn-1' },
    ], 'session-1')
    expect(hydrated[1]).toMatchObject({ thinking: 'full reasoning' })
    expect(hydrated[1]).not.toHaveProperty('deferredReasoning')
  })
})
