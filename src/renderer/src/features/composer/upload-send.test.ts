import { describe, expect, it } from 'vitest'
import { uploadSendState } from './upload-send'

const a = { id: 'a', status: 'uploading' }
const b = { id: 'b', status: 'queued' }
const first = { attachmentId: a.id, path: 'one.png' }
const second = { attachmentId: b.id, path: 'two.txt' }
const snapshot = { draft: 'session:draft', ids: new Set(['a', 'b']), existing: [] }

describe('upload send intent', () => {
  it('waits for the entire batch including overlapping cards and receipts', () => {
    expect(uploadSendState(snapshot, snapshot.draft, [a, b], [first])).toBe('wait')
    expect(uploadSendState(snapshot, snapshot.draft, [a], [second])).toBe('wait')
    expect(uploadSendState(snapshot, snapshot.draft, [], [second, first])).toBe('send')
  })
  it('cancels on removal, failure, replacement, or added uploads', () => {
    expect(uploadSendState(snapshot, snapshot.draft, [a], [])).toBe('cancel')
    expect(uploadSendState(snapshot, snapshot.draft, [a, { ...b, status: 'failed' }], [])).toBe('cancel')
    expect(uploadSendState(snapshot, snapshot.draft, [], [first, { ...second, attachmentId: 'other' }])).toBe('cancel')
    expect(uploadSendState(snapshot, snapshot.draft, [a, b, { ...a, id: 'other' }], [])).toBe('cancel')
  })
  it('never sends a changed session, draft or prior attachment set', () => {
    for (const draft of ['other:draft', 'session:edited']) {
      expect(uploadSendState(snapshot, draft, [], [first, second])).toBe('cancel')
    }
    const prior = { ...snapshot, existing: [JSON.stringify(['old', 'original'])] }
    expect(uploadSendState(prior, snapshot.draft, [], [first, second])).toBe('cancel')
    expect(uploadSendState(prior, snapshot.draft, [], [{ path: 'original', attachmentId: 'old' }, first, second])).toBe('send')
  })
})
