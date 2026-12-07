/** Pure attachment identity contracts: wire labels, draft persistence, queue
 * staging/merge, remote sanitization, history replay and readable export. */
import { expect, test } from '@playwright/test'
import { buildMentionMessage, parseMentionContent, userMessageDraft, type Mention } from '../src/renderer/src/features/conversation/shared/mention-context'
import { loadChatDraftState, saveChatDraft, saveChatDraftForSubmission } from '../src/renderer/src/features/conversation/shared/draft-store'
import { dispatchChatRequest } from '../src/renderer/src/core/engine/chat-send-request'
import { replayMessages } from '../src/renderer/src/core/engine/chat-history'
import { displayHistoryAttachments, isImageAttachment } from '../src/renderer/src/core/engine/chat-attachments'
import { serializeMessages } from '../src/renderer/src/features/conversation/shared/message-export'
import { remoteAttachmentsForRequest, rememberRemoteAttachment, clearRemoteAttachments } from '../src/main/engine/remote-attachments'
import { mergeQueueAttachmentReferences, remapQueueAttachmentReferences } from '../src/shared/queue-attachment-references'
import type { QueueAttachmentReceipt } from '../src/shared/next-turn-queue'
import { draftAttachments, freezeDraftAttachmentReferences, publishedAttachmentSources, restoreImageEditBase, restoreSessionAttachments, sessionMessageAttachments } from '../src/renderer/src/features/composer/attachments'
import { imageEditBaseForChat } from '../src/shared/model-kind'
import { isChatSubmission } from '../src/main/engine/protocol'

const file = { path: '.ae/attachments/a.png', name: '设计原稿.png', type: 'image/png', size: 25, attachmentId: 'attachment-a', referenceLabel: '图1' }
const ref = (path = file.path, id = file.attachmentId, label = '图1'): Mention => ({ source: 'file', origin: 'attachment', path, attachmentId: id, displayText: label, textOffset: 0 })

test('attachment label and identity survive a frozen path and repeated references without promoting hand-written text', () => {
  const text = `手写 @${file.path}；比较 @${file.path} 与 @b.png，再看 @${file.path}`
  const mentions = [{ ...ref(), textOffset: text.indexOf('；比较 ') + 4 },
    { ...ref('b.png', 'attachment-b', '图2'), textOffset: text.indexOf('@b.png') },
    { ...ref(), textOffset: text.lastIndexOf('@' + file.path) }]
  const frozen = remapQueueAttachmentReferences({ text, mentions: mentions.map(item => ({ ...item, textOffset: item.textOffset! })), revision: 1 }, new Map([[file.path, 'D:/repo/.ae/attachments/next-turn-a.png']]))
  const wire = buildMentionMessage(frozen.text, frozen.mentions)
  expect(wire).toContain('图1（文件：D:/repo/.ae/attachments/next-turn-a.png）')
  expect(wire).toContain('图2（文件：b.png）')
  expect(wire).toContain(`手写 @${file.path}`)
  // Existing serialization separates a chip from adjoining punctuation, so the
  // later reference moves by one UTF-16 code unit on its first wire round trip.
  expect(userMessageDraft(wire)).toEqual({ text: frozen.text.replace('@b.png，', '@b.png ，'),
    mentions: [frozen.mentions[0], frozen.mentions[1], { ...frozen.mentions[2], textOffset: frozen.mentions[2].textOffset + 1 }] })
  expect(parseMentionContent(wire).refs.map(item => item.a)).toEqual(['attachment-a', 'attachment-b', 'attachment-a'])
})

test('draft persists attachment-only content, keeps nonempty edits, and clears submitted attachments', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value)
  } })
  try {
    saveChatDraft('test', '', 'attachment-tests', [], 1, { attachments: [file], root: 'D:/repo' })
    expect(loadChatDraftState('test', 'attachment-tests')).toMatchObject({ attachments: [file], attachmentRoot: 'D:/repo' })
    saveChatDraft('test', '检查设计', 'attachment-tests')
    expect(loadChatDraftState('test', 'attachment-tests').attachments).toEqual([file])
    saveChatDraftForSubmission('test', '', 'attachment-tests', [], 5, { attachments: [{ ...file, remoteUploadId: 'live-only' }], root: null })
    expect(loadChatDraftState('test', 'attachment-tests')).toEqual({ text: '', mentions: [], revision: 5, attachments: [file] })
    saveChatDraft('test', '', 'attachment-tests')
    expect(loadChatDraftState('test', 'attachment-tests').attachments).toBeUndefined()
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('direct and remote requests retain the exact attachment label snapshot', async () => {
  const bodies: Record<string, unknown>[] = []
  await dispatchChatRequest(async body => { bodies.push(body) }, '正文', { sessionId: 's', attachments: [file] }, false)
  await dispatchChatRequest(async body => { bodies.push(body) }, '正文', { sessionId: 's', attachments: [{ ...file, remoteUploadId: 'token' }] }, true)
  await dispatchChatRequest(async body => { bodies.push(body) }, '切换后的正文', {
    sessionId: 's', workspaceRoot: 'D:/repo-next', workspaceBindingEpoch: 'epoch-next'
  }, true)
  expect(bodies[0].attachments).toEqual([{ name: file.path, type: file.type, displayName: file.name, size: file.size, attachmentId: file.attachmentId, referenceLabel: '图1' }])
  expect(bodies[1].attachments).toEqual([{ remoteUploadId: 'token', displayName: file.name, size: file.size, attachmentId: file.attachmentId, referenceLabel: '图1' }])
  expect(bodies[2]).toMatchObject({ workspaceRoot: 'D:/repo-next', workspaceBindingEpoch: 'epoch-next' })
})

test('immediate and queued image references follow the same frozen attachment order', async () => {
  const base = { ...file, sourceImage: { runId: 'old-run', assetId: 'selected-original' } }
  const material = { ...file, path: '.ae/attachments/b.png', attachmentId: 'b', referenceLabel: '图7' }
  const unused = { ...file, path: '.ae/attachments/not-selected.png', attachmentId: 'unused' }
  const text = `手写 @${material.path}；把 @${base.path} 的太阳换成 @${material.path} 再看 @${material.path}`
  const mentions = [
    { ...ref(base.path, base.attachmentId, '图5'), textOffset: text.indexOf('@' + base.path) },
    { ...ref(material.path, material.attachmentId, '历史图片'), textOffset: text.indexOf('@' + material.path, text.indexOf('换成')) },
    { ...ref(material.path, material.attachmentId, '历史图片'), textOffset: text.lastIndexOf('@' + material.path) }
  ]
  const captured = freezeDraftAttachmentReferences([base], [unused, material, base], mentions)
  expect(captured.attachments.map(({ attachmentId, referenceLabel }) => [attachmentId, referenceLabel]))
    .toEqual([['attachment-a', '图1'], ['b', '图2']])
  const unqueued = buildMentionMessage(text, captured.mentions)
  const bodies: Record<string, unknown>[] = []
  await dispatchChatRequest(async body => { bodies.push(body) }, unqueued, { sessionId: 's', attachments: captured.attachments }, false)
  expect(bodies[0].attachments).toEqual([
    { name: base.path, type: base.type, displayName: base.name, size: base.size, attachmentId: base.attachmentId, referenceLabel: '图1', sourceImage: base.sourceImage },
    { name: material.path, type: material.type, displayName: material.name, size: material.size, attachmentId: material.attachmentId, referenceLabel: '图2' }
  ])
  expect(parseMentionContent(unqueued).refs.map(({ a, d }) => [a, d])).toEqual([['attachment-a', '图1'], ['b', '图2'], ['b', '图2']])
  const snapshot = 'D:/repo/.ae/attachments/queued-b.png'
  const queued = remapQueueAttachmentReferences({ text, revision: 1,
    mentions: captured.mentions.map((mention, i) => ({ ...mention, textOffset: mentions[i].textOffset })) }, new Map([[material.path, snapshot]]))
  const { body, refs } = parseMentionContent(buildMentionMessage(queued.text, queued.mentions))
  expect(body).toContain(`手写 @${material.path}`)
  expect(refs.map(({ a, d, p }) => [a, d, p])).toEqual([
    ['attachment-a', '图1', base.path], ['b', '图2', snapshot], ['b', '图2', snapshot]
  ])
})

test('an explicit edit base is independent of attachment order, labels and image provenance', async () => {
  const material = { ...file, attachmentId: 'material', path: '.ae/attachments/material.png', sourceImage: { runId: 'newest', assetId: 'recent' } }
  const original = { ...file, inlineReference: true, referenceLabel: '图8' }
  const binding = { attachmentId: file.attachmentId, sha256: 'a'.repeat(64) }
  const frozen = freezeDraftAttachmentReferences([material, original], [], [], binding)
  expect(frozen.attachments.map(item => [item.attachmentId, item.referenceLabel])).toEqual([['material', '图1'], [file.attachmentId, '图2']])
  expect(draftAttachments([material, original], [], [])).toEqual([material])
  expect(() => freezeDraftAttachmentReferences([original, { ...original, path: 'renamed.png' }], [], [], binding)).toThrow(/本轮底图/)
  expect(() => freezeDraftAttachmentReferences([material, original], [], [], null)).toThrow(/本轮底图/)
  for (const remote of [false, true]) {
    await dispatchChatRequest(async body => {
      expect(imageEditBaseForChat(body)).toEqual(binding)
      expect(body.attachments).toEqual([expect.objectContaining({ attachmentId: material.attachmentId }), expect.objectContaining({ attachmentId: file.attachmentId })])
      expect(() => imageEditBaseForChat({ ...body, requiredModelKind: undefined })).toThrow(/出图模型/)
      expect(() => imageEditBaseForChat({ ...body, continuation: {} })).toThrow(/本轮底图/)
    }, '只修改指定的原图', { sessionId: 's', requiredModelKind: 'image', imageEditBase: binding,
      attachments: frozen.attachments.map(item => remote ? { ...item, remoteUploadId: item.attachmentId } : item) }, remote)
  }
})

test('history preserves a designated base or marks invalid intent; it never promotes an ordinary reference', () => {
  const base = { attachmentId: file.attachmentId, sha256: 'a'.repeat(64) }
  const attachment = { name: file.path, displayName: file.name, type: file.type, size: file.size, attachmentId: file.attachmentId, referenceLabel: '图1' }
  const replay = (selection: unknown, attachments = [attachment]) => replayMessages([{ id: 'user', role: 'user', content: '调整背景',
    metadata: { imageEditBase: selection, attachments } }])[0]
  const message = replay(base)
  expect(message.imageEditBase).toEqual(base)
  expect(replay(undefined).imageEditBase).toBeUndefined()
  expect(replay(base, []).imageEditBase).toBeNull()
  expect(replay(base, [attachment, { ...attachment, name: 'another.png' }]).imageEditBase).toBeNull()
  expect(replay({ ...base, sha256: 'wrong' }).imageEditBase).toBeNull()
  const restored = restoreSessionAttachments([], [], message.attachments ?? [], [], base)
  expect(draftAttachments(restored.attachments, restored.sources, [], base)).toHaveLength(1)
  expect(draftAttachments(restored.attachments, restored.sources, [], undefined)).toHaveLength(0)
  expect(restoreImageEditBase(base, undefined)).toEqual(base)
  expect(() => restoreImageEditBase(base, { ...base, sha256: 'b'.repeat(64) })).toThrow(/当前草稿已有不同的底图/)
})

test('the submission guard checks the HTTP pathname and only allows a base on a new chat request', () => {
  const origin = 'http://engine.invalid/tenant', chat = `${origin}/api/v1/chat`
  expect(isChatSubmission('POST', chat, origin, {})).toBe(true)
  expect(isChatSubmission('POST', `${chat}?view=plain#client`, origin, { imageEditBase: {} })).toBe(true)
  expect(isChatSubmission('POST', `${chat}/resume`, origin, {})).toBe(false)
  expect(() => isChatSubmission('POST', `${chat}/resume`, origin, { imageEditBase: {} })).toThrow(/只能随新消息/)
})

test('remote attachment sanitizer preserves metadata after resolving the session-owned upload receipt', () => {
  const target = { mode: 'remote' as const, baseUrl: 'https://attachment.invalid', instanceId: 'test' }
  try {
    const remoteUploadId = rememberRemoteAttachment(target, 's', file.path, file.type)
    const input = { remoteUploadId, attachmentId: file.attachmentId, referenceLabel: '图9', displayName: file.name, size: file.size }
    expect(remoteAttachmentsForRequest([input], target, 's')).toEqual([{ name: file.path, type: file.type, ...input, remoteUploadId: undefined }].map(({ remoteUploadId: _id, ...saved }) => saved))
    expect(() => remoteAttachmentsForRequest([input], target, 'other')).toThrow('会话已变化')
  } finally { clearRemoteAttachments() }
})

test('history and export retain original filenames and frozen labels', () => {
  const wire = buildMentionMessage(`检查 @${file.path}`, [{ ...ref(), textOffset: 3 }])
  const messages = replayMessages([{ id: 'user', role: 'user', content: wire, metadata: { attachments: [{ name: file.path, displayName: file.name,
    type: file.type, size: file.size, attachmentId: file.attachmentId, referenceLabel: '图1' }] } }])
  expect(messages[0].attachments).toEqual([file])
  expect(userMessageDraft(messages[0].content).mentions[0]).toMatchObject({ attachmentId: 'attachment-a', displayText: '图1' })
  const exported = serializeMessages(messages)
  expect(exported).toContain('检查 图1')
  expect(exported).toContain(`图1：${file.name}（${file.path}）`)
  expect(exported).not.toContain('aether-refs')
})

test('live and snapshot history tolerate malformed attachments without losing valid image metadata', () => {
  const malformed = { name: file.path, displayName: file.name, type: 42, size: file.size, attachmentId: file.attachmentId, referenceLabel: file.referenceLabel }
  const input: unknown = [{ ...malformed, type: file.type }, null, { name: 42 }, malformed, { displayName: 'missing path' }]
  expect(displayHistoryAttachments(input)).toEqual([file, { ...file, type: '' }])
  expect(displayHistoryAttachments({ file })).toEqual([])
  expect(isImageAttachment({ type: 42 })).toBe(false)
  for (const attachments of [input, {}, [null], [malformed]]) {
    const message = replayMessages([{ id: 'user', role: 'user', content: '', metadata: { attachments } as never }])[0]
    expect(message.id).toBe('user')
    expect(message.content).toBe('')
    if (attachments === input) {
      expect(message.attachments).toEqual([file, { ...file, type: '' }])
      expect(message.attachmentUnavailable).toBe(false)
    } else if (Array.isArray(attachments) && attachments[0] === malformed) {
      expect(message.attachments).toEqual([{ ...file, type: '' }])
    } else {
      expect(message.attachments).toEqual([])
      expect(message.attachmentUnavailable).toBe(true)
    }
  }
  const validOnly = replayMessages([{ id: 'image', role: 'user', content: '', metadata: { attachments: [{ ...malformed, type: file.type }] } }])[0]
  expect(validOnly.attachments).toEqual([file])
  expect(validOnly.attachmentUnavailable).toBe(false)
  const empty = replayMessages([{ id: 'empty', role: 'user', content: '', metadata: { attachments: [] } }])[0]
  expect(empty.attachmentUnavailable).toBe(false)
})

function receipt(id: string, path: string, hash = 'a'.repeat(64)): QueueAttachmentReceipt {
  return { kind: 'local-workspace', scope: { source: { mode: 'embedded', endpoint: '', accountId: null }, tenantId: 't', namespace: { id: 'n', generation: 'g' }, owner: 'work', taskId: 's' },
    attachmentId: id, referenceLabel: '图1', path, name: path, mime: 'image/png', bytes: 25, receiptId: path, sha256: hash }
}

test('merging numbered queue messages deduplicates stable IDs and rewrites only their authored paths', () => {
  const a = receipt('a', '.ae/a.png'), b = receipt('b', '.ae/b.png'), repeated = receipt('a', '.ae/copy-a.png')
  const text = '@D:/repo/.ae/a.png @D:/repo/.ae/b.png @D:/repo/.ae/copy-a.png'
  const mentions = [ref('D:/repo/.ae/a.png', 'a'), ref('D:/repo/.ae/b.png', 'b'), ref('D:/repo/.ae/copy-a.png', 'a')]
    .map(mention => ({ ...mention, textOffset: text.indexOf('@' + mention.path) }))
  const merged = mergeQueueAttachmentReferences({ text, mentions, revision: 2 }, [a, b, repeated])
  expect(merged.attachments.map(item => [item.attachmentId, item.referenceLabel])).toEqual([['a', '图1'], ['b', '图2']])
  expect(merged.draft.text).toBe('@D:/repo/.ae/a.png @D:/repo/.ae/b.png @D:/repo/.ae/a.png')
  expect(merged.draft.mentions.map(item => item.displayText)).toEqual(['图1', '图2', '图1'])
  expect(userMessageDraft(buildMentionMessage(merged.draft.text, merged.draft.mentions)).mentions).toEqual(merged.draft.mentions)
  expect(() => mergeQueueAttachmentReferences({ text: '', mentions: [], revision: 1 }, [a, { ...repeated, sha256: 'b'.repeat(64) }])).toThrow('内容在待发消息之间已变化')
})

test('sourceAttachment survives transport, remote sanitization, history replay, queue merge and session reconciliation', async () => {
  const sourceAttachment = { messageId: 'user-turn-1', attachmentId: file.attachmentId }
  const withOrigin = { ...file, sourceAttachment }
  const bodies: Record<string, unknown>[] = []
  await dispatchChatRequest(async body => { bodies.push(body) }, '继续改图', { sessionId: 's', attachments: [withOrigin] }, false)
  expect(bodies[0].attachments).toEqual([expect.objectContaining({ attachmentId: file.attachmentId, sourceAttachment })])

  const target = { mode: 'remote' as const, baseUrl: 'https://attachment.invalid', instanceId: 'test-src' }
  try {
    const token = rememberRemoteAttachment(target, 's1', '.ae/remote-a.png', file.type)
    const sanitized = remoteAttachmentsForRequest([
      { displayName: file.name, size: file.size, attachmentId: file.attachmentId, sourceAttachment, remoteUploadId: token }
    ], target, 's1')
    expect(sanitized).toEqual([expect.objectContaining({ name: '.ae/remote-a.png', sourceAttachment })])
  } finally { clearRemoteAttachments() }

  expect(displayHistoryAttachments([{ name: file.path, displayName: file.name, type: file.type, size: file.size, attachmentId: file.attachmentId, referenceLabel: file.referenceLabel, sourceAttachment }])).toEqual([withOrigin])
  expect(displayHistoryAttachments([{ name: file.path, displayName: file.name, type: file.type, size: file.size, attachmentId: file.attachmentId, referenceLabel: file.referenceLabel, sourceAttachment: { messageId: 'only-one' } }])).toEqual([file])

  const mergedQueue = mergeQueueAttachmentReferences({ text: '', mentions: [], revision: 1 }, [
    receipt('a', '.ae/a.png'),
    { ...receipt('a', '.ae/copy-a.png'), sourceAttachment: { messageId: 'm1', attachmentId: 'a' } }
  ])
  expect(mergedQueue.attachments[0].sourceAttachment).toEqual({ messageId: 'm1', attachmentId: 'a' })

  const messages = [
    { id: 'user-turn-1', role: 'user' as const, content: '', createdAt: 1, attachments: [file] },
    {
      id: 'assistant-1', role: 'assistant' as const, content: '', createdAt: 2,
      finalResult: {
        schemaVersion: 1 as const, sessionId: 's', turnId: 't1', runId: 'r1', assistantMessageId: 'assistant-1',
        publishedAt: 2, presentation: 'generated-image' as const, text: '',
        items: [{ id: 'o1', assetId: 'o1', path: 'out.png', name: 'out.png', mimeType: 'image/png', kind: 'image' as const, size: 10, sha256: '1'.repeat(64) }],
        imageInputs: [{ id: 'i1', assetId: 'i1', path: 'in.png', name: file.name, mimeType: file.type, kind: 'image' as const, size: file.size, sha256: '2'.repeat(64), sourceAttachment }]
      }
    }
  ]
  expect(publishedAttachmentSources(messages).get(file.attachmentId)).toEqual(sourceAttachment)
  expect(sessionMessageAttachments(messages)).toEqual([withOrigin])

  // Conflicting published messageIds for the same attachmentId are never guessed.
  const conflicting = [
    ...messages,
    {
      id: 'assistant-2', role: 'assistant' as const, content: '', createdAt: 3,
      finalResult: {
        ...messages[1].finalResult!, turnId: 't2', runId: 'r2', assistantMessageId: 'assistant-2',
        imageInputs: [{ id: 'i2', assetId: 'i2', path: 'in2.png', name: file.name, mimeType: file.type, kind: 'image' as const, size: file.size, sha256: '2'.repeat(64), sourceAttachment: { messageId: 'user-turn-other', attachmentId: file.attachmentId } }]
      }
    }
  ]
  expect(publishedAttachmentSources(conflicting).get(file.attachmentId)).toBeUndefined()
})
