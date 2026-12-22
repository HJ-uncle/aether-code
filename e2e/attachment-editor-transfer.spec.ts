/** Pure editor transfer checks: foreign drags cannot supply resources; copied
 * attachment occurrences rebind only to still-owned IDs, without altering prose. */
import { expect, test } from '@playwright/test'
import { attachmentReferences, attachmentMention } from '../src/renderer/src/features/conversation/shared/attachment-references'
import {
  attachmentDragKey,
  attachmentDropReference,
  clipboardAttachmentsForDraft,
  formatClipboardPlainText,
  readAttachmentClipboard,
  rebindAttachmentClipboard,
  remapCrossSessionClipboard,
  saveAttachmentClipboard
} from '../src/renderer/src/features/conversation/shared/attachment-editor-transfer'

const files = attachmentReferences([
  { attachmentId: 'photo-a', path: 'a.png', name: 'a.png', type: 'image/png', size: 1 },
  { attachmentId: 'photo-b', path: 'b.png', name: 'b.png', type: 'image/png', size: 2 }
])

test('attachment drops select current IDs and never adopt a transferred path', () => {
  expect(attachmentDropReference(JSON.stringify({ id: 'photo-a', path: 'C:/foreign.png' }), files)).toBe(files[0])
  for (const raw of ['null', '{}', '{', '"photo-a"', '{"id":"missing"}', '{"id":1}'])
    expect(attachmentDropReference(raw, files)).toBeUndefined()
})

test('an internal chip drag belongs to its exact input instance', () => {
  expect(attachmentDragKey('{"owner":"code","key":"m3"}', 'code')).toBe('m3')
  expect(attachmentDragKey('{"owner":"work","key":"m3"}', 'code')).toBeUndefined()
  expect(attachmentDragKey('{"owner":"code","key":12}', 'code')).toBeUndefined()
  expect(attachmentDragKey('broken', 'code')).toBeUndefined()
})

test('clipboard preserves repeated occurrences and rebinds changed paths and labels by ID', () => {
  const text = '手写 @a.png；比较 @a.png 与 @a.png，最后 @b.png。'
  const first = text.indexOf('@a.png', text.indexOf('比较')), second = text.indexOf('@a.png', first + 1)
  const draft = { text, mentions: [
    { ...attachmentMention(files[0]), textOffset: first },
    { ...attachmentMention(files[0]), textOffset: second },
    { ...attachmentMention(files[1]), textOffset: text.indexOf('@b.png') }
  ] }
  const current = attachmentReferences([files[1].file, { ...files[0].file, path: 'edited/photo-a.png' }])
  const result = rebindAttachmentClipboard(draft, current)!
  expect(result.text).toBe('手写 @a.png；比较 @edited/photo-a.png 与 @edited/photo-a.png，最后 @b.png。')
  expect(result.mentions.map(mention => mention.displayText)).toEqual(['图2', '图2', '图1'])
  expect(result.mentions.map(mention => result.text.slice(mention.textOffset, mention.textOffset! + `@${mention.path}`.length)))
    .toEqual(['@edited/photo-a.png', '@edited/photo-a.png', '@b.png'])
  expect(draft.text).toBe(text)
  expect(draft.mentions[0].path).toBe('a.png')
})

test('clipboard cannot revive removed attachments or turn ordinary text into chips', () => {
  const draft = { text: '@a.png', mentions: [{ ...attachmentMention(files[0]), textOffset: 0 }] }
  expect(rebindAttachmentClipboard(draft, [files[1]])).toBeNull()
  expect(rebindAttachmentClipboard({ ...draft, mentions: [] }, files)).toBeNull()
  expect(rebindAttachmentClipboard({ ...draft, mentions: [{ ...draft.mentions[0], textOffset: 2 }] }, files)).toBeNull()
})

test('cross-session clipboard keeps readable plain text, deduplicates source attachments and remaps cloned receipts', () => {
  const sourceRefs = attachmentReferences([
    { attachmentId: 'note-src', path: '.ae/attachments/备忘录文本-核心理念-1111.txt', name: '备忘录文本-核心理念.txt', type: 'text/plain;charset=utf-8', size: 2048 },
    { attachmentId: 'img-src', path: '.ae/attachments/image-1111.png', name: 'image.png', type: 'image/png', size: 1024 }
  ])
  const noteMention = attachmentMention(sourceRefs[0])
  const imgMention = attachmentMention(sourceRefs[1])
  const text = `请看 @${noteMention.path} 与 @${imgMention.path}，再次强调 @${noteMention.path}。`
  const firstNote = text.indexOf(`@${noteMention.path}`)
  const imgOffset = text.indexOf(`@${imgMention.path}`)
  const secondNote = text.indexOf(`@${noteMention.path}`, imgOffset)
  const draft = {
    text,
    mentions: [
      { ...noteMention, textOffset: firstNote },
      { ...imgMention, textOffset: imgOffset },
      { ...noteMention, textOffset: secondNote }
    ]
  }
  expect(formatClipboardPlainText(draft)).toBe('请看 @备忘录 · 核心理念 与 @图1，再次强调 @备忘录 · 核心理念。')
  expect(clipboardAttachmentsForDraft(draft, sourceRefs).map(item => item.attachmentId)).toEqual(['note-src', 'img-src'])

  const existingTarget = [{ attachmentId: 'existing-img', path: '.ae/attachments/existing.png', name: 'existing.png', type: 'image/png', size: 500 }]
  const imported = new Map([
    ['note-src', { attachmentId: 'note-dst', path: '.ae/attachments/备忘录文本-核心理念-2222.txt', name: '备忘录文本-核心理念.txt', type: 'text/plain;charset=utf-8', size: 2048, inlineReference: true }],
    ['img-src', { attachmentId: 'img-dst', path: '.ae/attachments/image-2222.png', name: 'image.png', type: 'image/png', size: 1024, inlineReference: true }]
  ])
  const remapped = remapCrossSessionClipboard(draft, imported, existingTarget)!
  expect(remapped.text).toBe('请看 @.ae/attachments/备忘录文本-核心理念-2222.txt 与 @.ae/attachments/image-2222.png，再次强调 @.ae/attachments/备忘录文本-核心理念-2222.txt。')
  expect(remapped.mentions.map(item => [item.attachmentId, item.displayText])).toEqual([
    ['note-dst', '备忘录 · 核心理念'],
    ['img-dst', '图2'],
    ['note-dst', '备忘录 · 核心理念']
  ])
  for (const mention of remapped.mentions) {
    expect(remapped.text.slice(mention.textOffset, mention.textOffset! + `@${mention.path}`.length)).toBe(`@${mention.path}`)
  }

  saveAttachmentClipboard({ token: 'tok-1', draft, scope: 'scope-a', engineSource: 1, sourceSessionId: 'sess-a', sourceRoot: '/a', attachments: clipboardAttachmentsForDraft(draft, sourceRefs) })
  expect(readAttachmentClipboard('tok-1')?.sourceSessionId).toBe('sess-a')
  expect(readAttachmentClipboard('wrong')).toBeNull()
})
