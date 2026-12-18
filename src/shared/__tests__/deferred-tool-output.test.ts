import { describe, expect, it } from 'vitest'
import { replayMessages, type EngineHistoryRow } from '@renderer/core/engine/chat-history'

const call: EngineHistoryRow = { role: 'assistant', id: 'assistant', toolCall: { name: 'read_file', id: 'call', args: { path: 'notes' } } }
const deferredBody = { sessionId: 'owner', messageId: 'receipt', bytes: 100000 }
const row: EngineHistoryRow = { id: 'receipt', role: 'tool', toolCallId: 'call', content: '', deferredBody, success: true }

describe('deferred tool output replay', () => {
  it('preserves the result identity and status without loading a body', () => {
    const [message] = replayMessages([call, row], 'owner')
    expect(message.tools).toMatchObject([{ id: 'call', name: 'read_file', result: '', state: 'done', deferredBody }])
    expect(replayMessages([call, { ...row, success: false, error: 'failed' }], 'owner')[0].tools[0])
      .toMatchObject({ state: 'error', error: 'failed', deferredBody })
  })

  it('rejects foreign sessions, missing owners, mismatched receipts and invalid byte counts', () => {
    for (const owner of [undefined, 'another']) expect(replayMessages([call, row], owner)[0].tools[0].deferredBody).toBeUndefined()
    for (const invalid of [{ ...row, id: 'another' }, { ...row, deferredBody: { ...deferredBody, bytes: -1 } }]) {
      expect(replayMessages([call, invalid], 'owner')[0].tools[0].deferredBody).toBeUndefined()
    }
  })

  it('keeps ordinary historical results available without a session argument', () => {
    const tool = replayMessages([call, { ...row, content: 'ready', deferredBody: undefined }])[0].tools[0]
    expect(tool.result).toBe('ready')
    expect(tool.deferredBody).toBeUndefined()
  })
})
