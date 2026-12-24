/** Pure contracts: inline resource selection, replay, snapshot deduplication and home persistence. */
import { expect, test } from 'vitest'
import type { ChatAttachment, ChatMessage } from '../engine/useChat'
import type { Mention } from '../../features/conversation/shared/mention-context'
import { draftAttachments, draftAttachmentsAfterSubmission, freezeDraftAttachmentReferences, historyImageReferences, mergeSessionAttachments, restoreSessionAttachments, sessionMessageAttachments } from '../../features/composer/attachments'
import { attachmentIdentity, attachmentMention, attachmentReferences, moveAttachmentIntoStripOrder, setAttachmentInlineState } from '../../features/conversation/shared/attachment-references'
import { inlineAttachmentDragId } from '../../features/conversation/shared/attachment-editor-transfer'
import { normalizeSessionState } from '../../features/sessions/state'
import { sessionResourceSelection } from '../../features/workspace/resource-selection'

const file = (path: string, name = path): ChatAttachment => ({ path, name, type: 'text/plain;charset=utf-8', size: 2048 })
const reference = (path: string, origin: Mention['origin'] = 'attachment'): Mention => ({ source: 'file', origin, path, displayText: '粘贴的文本', textOffset: 0 })

test('only referenced resources join explicit pending attachments, with one receipt per path', () => {
  const pending = { ...file('.ae/attachments/pending.txt'), remoteUploadId: 'live-token' }
  const selected = file('.ae/attachments/pasted.txt'), unused = file('.ae/attachments/unused.txt')
  const result = draftAttachments([pending], [pending, selected, unused], [reference(selected.path), reference(pending.path), reference(selected.path)])
  expect(result).toEqual([pending, selected])
  expect(draftAttachments([], [selected, unused], [])).toEqual([])
  expect(result[0].remoteUploadId).toBe('live-token')
})

test('resource references do not attach workspace/artifact bytes or duplicate snapshots', () => {
  const snapshot = file('snapshot.txt'), workspace = file('workspace.txt'), artifact = file('artifact.txt'), legacy = file('legacy.txt')
  const mentions: Mention[] = [
    { ...reference(snapshot.path), content: 'captured original text' },
    reference(workspace.path, 'workspace'), reference(artifact.path, 'artifact'),
    { source: 'file', path: legacy.path, displayText: legacy.name }
  ]
  expect(draftAttachments([snapshot], [snapshot, workspace, artifact, legacy], mentions)).toEqual([legacy])
  expect(draftAttachments([snapshot], [], [{ ...reference(snapshot.path), content: '' }])).toEqual([])
})

test('restoring a sent turn preserves inline resources without adding a second attachment chip', () => {
  const pending = file('new-upload.txt'), pasted = file('.ae/attachments/paste.txt'), oldUpload = file('original-upload.txt')
  const restored = restoreSessionAttachments([pending], [], [pasted, oldUpload], [reference(pasted.path)])
  expect(restored.attachments).toEqual([pending, oldUpload])
  expect(restored.sources).toEqual([pasted, oldUpload])
  expect(draftAttachments(restored.attachments, restored.sources, [reference(pasted.path)])).toEqual([pending, oldUpload, pasted])
  expect(draftAttachments(restored.attachments, restored.sources, [])).toEqual([pending, oldUpload])
})

test('source reconciliation uses user attachment receipts and keeps richer existing upload metadata', () => {
  const existing = { ...file('.ae/attachments/a.txt', 'Original title.txt'), remoteUploadId: 'token' }
  const replayed = file('.ae\\attachments\\a.txt', 'a.txt'), second = file('b.txt'), generated = file('generated.txt')
  const messages = [
    { role: 'user', attachments: [replayed, second] },
    { role: 'assistant', attachments: [generated] },
    { role: 'user', attachments: [second] }
  ] as ChatMessage[]
  const recovered = sessionMessageAttachments(messages)
  expect(recovered).toEqual([replayed, second])
  expect(mergeSessionAttachments([existing], recovered)).toEqual([existing, second])
})

test('home resources survive persistence independently from pending uploads and invalid receipts are rejected', () => {
  const pasted = { ...file('.ae/attachments/paste.txt'), remoteUploadId: 'ephemeral' }
  const pending = file('upload.txt')
  const state = normalizeSessionState({ homeSources: [pasted, { ...pasted, size: -1 }, { path: 'incomplete' }], homeAttachments: [pending] })
  expect(state.homeSources).toEqual([file(pasted.path)])
  expect(state.homeAttachments).toEqual([pending])
  expect(normalizeSessionState(JSON.parse(JSON.stringify(state))).homeSources).toEqual(state.homeSources)
  expect(normalizeSessionState({}).homeSources).toEqual([])
})

test('restored inline file receipts remain undoable without sending deleted tags from pending or sources', () => {
  const selected = { ...file('selected.txt'), inlineReference: true }
  const deleted = { ...file('deleted.txt'), inlineReference: true }
  const state = normalizeSessionState({ homeAttachments: [selected, deleted], homeSources: [selected, deleted] })
  expect(state.homeAttachments).toEqual([selected, deleted])
  expect(draftAttachments(state.homeAttachments, state.homeSources, [reference(selected.path)])).toEqual([selected])
  expect(draftAttachments(state.homeAttachments, state.homeSources, [])).toEqual([])
  expect(draftAttachments(state.homeAttachments, state.homeSources, [reference(selected.path), reference(deleted.path)])).toEqual([selected, deleted])
})

test('only a selected historical image joins this turn, even when multiple images share a name', () => {
  const picture = (id: string): ChatAttachment => ({ path: `.ae/attachments/${id}/sun.png`, name: 'sun.png',
    type: 'image/png', size: 512, attachmentId: id })
  const base = { ...picture('base'), sourceImage: { runId: 'run-original', assetId: 'asset-original' } }
  const older = picture('older'), selected = picture('selected')
  const sources = [older, base, selected, file('sun.txt')]
  const choices = historyImageReferences(attachmentReferences([base]), sources, 'sun.png')
  expect(choices.map(choice => choice.id)).toEqual(['selected', 'older'])
  expect(draftAttachments([base], sources, [])).toEqual([base])
  const mention = attachmentMention(choices[0])
  expect(draftAttachments([base], sources, [mention, mention])).toEqual([base, selected])

  const restored = restoreSessionAttachments([base], [], [base, selected], [mention])
  const inline = { ...selected, inlineReference: true }
  expect(restored.attachments).toEqual([base, inline])
  expect(restored.sources).toEqual([base, selected])
  expect(draftAttachments(restored.attachments, restored.sources, [mention])).toEqual([base, inline])
  expect(draftAttachments(restored.attachments, restored.sources, [])).toEqual([base])
})

test('refilling image mentions in reverse prose order preserves the submitted image order', () => {
  const base = { ...file('base.png'), type: 'image/png', attachmentId: 'base',
    sourceImage: { runId: 'old-run', assetId: 'original' } }
  const material = { ...file('material.png'), type: 'image/png', attachmentId: 'material' }
  const [baseRef, materialRef] = attachmentReferences([base, material])
  const first = freezeDraftAttachmentReferences([base], [material], [attachmentMention(materialRef), attachmentMention(baseRef)])
  expect(first.attachments.map(file => file.attachmentId)).toEqual(['base', 'material'])
  const restored = restoreSessionAttachments([], [], first.attachments, first.mentions)
  const draft = normalizeSessionState(JSON.parse(JSON.stringify({ homeAttachments: restored.attachments, homeSources: restored.sources })))
  const replay = freezeDraftAttachmentReferences(draft.homeAttachments, draft.homeSources, first.mentions)
  expect(replay.attachments.map(({ attachmentId, referenceLabel, sourceImage }) => ({ attachmentId, referenceLabel, sourceImage })))
    .toEqual([{ attachmentId: 'base', referenceLabel: '图1', sourceImage: base.sourceImage },
      { attachmentId: 'material', referenceLabel: '图2', sourceImage: undefined }])
  expect(replay.mentions.map(ref => ref.displayText)).toEqual(['图2', '图1'])
  expect(freezeDraftAttachmentReferences(draft.homeAttachments, draft.homeSources, [first.mentions[1]])
    .attachments.map(file => file.attachmentId)).toEqual(['base'])
})

test('queue acknowledgement does not discard original receipts from a later edit', () => {
  const base = { ...file('base.png'), type: 'image/png', attachmentId: 'base',
    sourceImage: { runId: 'old-run', assetId: 'original' } }
  const material = { ...file('material.png'), type: 'image/png', attachmentId: 'material' }
  const mentions = attachmentReferences([base, material]).map(attachmentMention)
  const upload = { ...file('new.txt'), attachmentId: 'new' }
  const current = [base, upload]
  const kept = draftAttachmentsAfterSubmission(current, [base], false)
  expect(freezeDraftAttachmentReferences(kept, [material], mentions).attachments.map(file => file.attachmentId))
    .toEqual(['base', 'new', 'material'])
  expect(draftAttachmentsAfterSubmission(current, [base], true)).toEqual([upload])
  const replacement = { ...base, attachmentId: 'replacement' }
  expect(draftAttachmentsAfterSubmission([replacement, upload], [base], true)).toEqual([replacement, upload])
})

test('old refs match the old receipt despite slash style, never a replacement at that path', () => {
  const photo = { ...file('.ae/attachments/sun.png', 'sun.png'), type: 'image/png' }
  const old = { ...reference(photo.path), attachmentId: attachmentIdentity(photo) }
  const windows = { ...photo, path: photo.path.replaceAll('/', '\\') }
  expect(freezeDraftAttachmentReferences([], [windows], [old]).attachments).toEqual([
    { ...windows, attachmentId: old.attachmentId, referenceLabel: '图1' }
  ])
  const newPhoto = { ...windows, attachmentId: 'replacement' }
  for (const stale of [old, { ...old, attachmentId: 'original' }]) {
    expect(() => freezeDraftAttachmentReferences([newPhoto], [photo], [stale])).toThrow('这条附件引用已不可用')
  }
  expect(mergeSessionAttachments([newPhoto], [{ ...photo, attachmentId: 'original',
    sourceImage: { runId: 'earlier', assetId: 'different' } }])).toEqual([newPhoto])
})

test('persisted draft keeps exact original image source but not a live upload token', () => {
  const photo = { ...file('original.png'), type: 'image/png', attachmentId: 'photo', referenceLabel: '图2' }
  const sourceImage = { runId: 'origin-run', assetId: 'origin-asset' }
  const draft = normalizeSessionState({ homeAttachments: [
    { ...photo, sourceImage, remoteUploadId: 'live-only' },
    { ...photo, sourceImage: { runId: 'incomplete' } }
  ] })
  expect(draft.homeAttachments).toEqual([{ ...photo, sourceImage }, photo])
  expect(normalizeSessionState(JSON.parse(JSON.stringify(draft))).homeAttachments).toEqual(draft.homeAttachments)
})

test('deleting the final resource tag persists an explicit empty selection without disabling untouched Agent defaults', () => {
  const state = normalizeSessionState({ homeResources: { skills: [], mcpServers: ['server'], knowledgeBases: [],
    resourceOverrides: ['skills', 'skills', 'invalid'] } })
  expect(state.homeResources.resourceOverrides).toEqual(['skills'])
  expect(sessionResourceSelection(state.homeResources, 'skills')).toEqual([])
  expect(sessionResourceSelection(state.homeResources, 'mcpServers')).toEqual(['server'])
  expect(sessionResourceSelection(state.homeResources, 'knowledgeBases')).toBeUndefined()
  expect(sessionResourceSelection(normalizeSessionState({}).homeResources, 'skills')).toBeUndefined()
  const restored = normalizeSessionState(JSON.parse(JSON.stringify(state)))
  expect(sessionResourceSelection(restored.homeResources, 'skills')).toEqual([])
})

test('bidirectional strip/inline movement preserves order, source promotion and persisted strip pinning', () => {
  const red = { ...file('red.png', 'red.png'), type: 'image/png', attachmentId: 'red' }
  const blue = { ...file('blue.png', 'blue.png'), type: 'image/png', attachmentId: 'blue' }
  const notes = { ...file('notes.txt', 'notes.txt'), attachmentId: 'notes', inlineReference: true }
  const pasted = { ...file('粘贴的文本-1.txt', '粘贴的文本-1.txt'), attachmentId: 'pasted' }

  const movedInline = setAttachmentInlineState([red, blue, notes], 'red', true)
  expect(movedInline.find(item => item.attachmentId === 'red')?.inlineReference).toBe(true)

  const redAfterBlue = moveAttachmentIntoStripOrder(movedInline, red, ['blue'], { id: 'blue', after: true })
  expect(redAfterBlue.map(item => [item.attachmentId, item.inlineReference])).toEqual([
    ['blue', undefined], ['red', false], ['notes', true]
  ])

  const notesBeforeBlue = moveAttachmentIntoStripOrder(redAfterBlue, notes, ['blue', 'red'], { id: 'blue', after: false })
  expect(notesBeforeBlue.map(item => [item.attachmentId, item.inlineReference])).toEqual([
    ['notes', false], ['blue', undefined], ['red', false]
  ])

  const pastedAtStripEnd = moveAttachmentIntoStripOrder(notesBeforeBlue, pasted, ['notes', 'blue', 'red'])
  expect(pastedAtStripEnd.map(item => [item.attachmentId, item.inlineReference])).toEqual([
    ['notes', false], ['blue', undefined], ['red', false], ['pasted', false]
  ])

  const toEmptyStrip = moveAttachmentIntoStripOrder([movedInline[0], notes], notes, [])
  expect(toEmptyStrip.map(item => [item.attachmentId, item.inlineReference])).toEqual([
    ['notes', false], ['red', true]
  ])

  const persisted = normalizeSessionState({ homeAttachments: pastedAtStripEnd })
  expect(persisted.homeAttachments.map(item => [item.attachmentId, item.inlineReference])).toEqual([
    ['notes', false], ['blue', undefined], ['red', false], ['pasted', false]
  ])

  expect(inlineAttachmentDragId(JSON.stringify({ owner: 'o', key: 'k', attachmentId: 'red' }))).toBe('red')
  expect(inlineAttachmentDragId(JSON.stringify({ owner: 'o', key: 'k' }))).toBeNull()
  expect(inlineAttachmentDragId('invalid')).toBeNull()
})

test('attachment sha256 persists valid digests and survives metadata merging', () => {
  const upper = 'A'.repeat(64)
  const lower = 'a'.repeat(64)
  const valid = { ...file('same.png', 'same.png'), type: 'image/png', sha256: upper }
  const invalid = { ...file('bad.png', 'bad.png'), type: 'image/png', sha256: 'not-a-digest' }
  const state = normalizeSessionState({ homeAttachments: [valid, invalid], homeSources: [valid] })
  expect(state.homeAttachments[0].sha256).toBe(lower)
  expect(state.homeAttachments[1].sha256).toBeUndefined()
  expect(state.homeSources[0].sha256).toBe(lower)

  const replayed = { ...file('same.png', 'same.png'), type: 'image/png' }
  expect(mergeSessionAttachments([replayed], [{ ...replayed, sha256: lower }])[0].sha256).toBe(lower)
})
