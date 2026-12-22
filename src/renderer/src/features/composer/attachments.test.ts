import { expect, test } from 'vitest'
import type { ChatAttachment } from '../../core/engine/useChat'
import type { Mention } from '../conversation/shared/mention-context'
import { draftAttachments, freezeDraftAttachmentReferences } from './attachments'

const file: ChatAttachment = { path: 'notes.txt', name: 'notes.txt', type: 'text/plain', size: 8, attachmentId: 'notes' }
const mention: Mention = { source: 'file', path: file.path, displayText: file.name, origin: 'attachment', attachmentId: file.attachmentId }

test('sending plain text and clearing the draft do not read historical attachment paths', () => {
  let reads = 0
  const history = [{ ...file, get path() { reads++; return file.path } }]
  expect(freezeDraftAttachmentReferences([], history, [])).toEqual({ attachments: [], mentions: [] })
  expect(draftAttachments([], history, [])).toEqual([])
  const snapshots: Mention[] = [{ ...mention, content: '' }, { ...mention, origin: 'workspace' }]
  expect(freezeDraftAttachmentReferences([], history, snapshots)).toEqual({ attachments: [], mentions: snapshots })
  expect(reads).toBe(0)
})

test('pending files and explicit references still resolve receipts and reject stale identities', () => {
  const receipt = { ...file, remoteUploadId: 'live' }
  expect(draftAttachments([file], [receipt], [])).toEqual([receipt])
  expect(draftAttachments([], [receipt], [mention])).toEqual([receipt])
  expect(() => freezeDraftAttachmentReferences([], [receipt], [{ ...mention, attachmentId: 'stale' }])).toThrow('附件引用已不可用')
})
