// Navigating from a sent reference to its real derivatives must use an immutable receipt, never matching pixels/names.
import { test, expect } from '@playwright/test'
import {
  normalizeFinalResult,
  type FinalResult,
  type FinalResultItem,
  type ImageSourceAttachment
} from '../src/shared/final-result'
import {
  CanvasBoard,
  CanvasPublicationHistory,
  imagePreviewReference,
  imagePreviewTrail,
  type CanvasImage
} from '../src/renderer/src/features/canvas/canvas-board'
import { attachmentPreviewOrigin } from '../src/renderer/src/features/conversation/shared/attachment-preview-origin'
const asset = (id: string): FinalResultItem => ({
  id,
  assetId: id,
  path: id + '/cat.png',
  name: 'cat.png',
  mimeType: 'image/png',
  kind: 'image',
  size: 42,
  sha256: 'a'.repeat(64)
})
const result = (id: string, inputs: FinalResultItem[] = [], time = 1): FinalResult => ({
  schemaVersion: 1,
  sessionId: 's',
  turnId: 't-' + id,
  runId: id,
  assistantMessageId: 'reply-' + id,
  publishedAt: time,
  presentation: 'generated-image',
  text: '',
  items: [
    {
      ...asset('out-' + id),
      imageFrame: { index: 1, prompt: 'p', inputAssetIds: inputs.map((i) => i.assetId) }
    }
  ],
  imageInputs: inputs
})
const binding = (id: string, mid = 'sent'): ImageSourceAttachment => ({
  messageId: mid,
  attachmentId: id
})
const upload = (id: string, aid: string, mid = 'sent'): FinalResultItem => ({
  ...asset(id),
  sourceAttachment: binding(aid, mid)
})
function project(...rs: FinalResult[]): readonly CanvasImage[] {
  const store = new Map<string, string>(),
    storage: Storage = {
      get length() {
        return store.size
      },
      getItem: (k) => store.get(k) ?? null,
      key: (i) => [...store.keys()][i] ?? null,
      setItem(k, v) {
        store.set(k, v)
      },
      removeItem(k) {
        store.delete(k)
      },
      clear() {
        store.clear()
      }
    }
  const history = new CanvasPublicationHistory('s'),
    board = new CanvasBoard(storage, 'local', 's')
  history.observe(
    rs.map((r) => ({ id: r.assistantMessageId, finalResult: normalizeFinalResult(r) }))
  )
  board.syncPublications(history)
  const revision = board.snapshot()
  const images = board.previewImages('s')
  expect(board.snapshot()).toBe(revision)
  return images
}
const ctx = { sessionId: 's', messageId: 'sent' }
const file = (
  id?: string
): { name: string; type: string; attachmentId?: string; sha256: string } => ({
  name: 'cat.png',
  type: 'image/png',
  attachmentId: id,
  sha256: 'a'.repeat(64)
})
test('same-name and byte-identical uploads lead to their own immutable inputs, never to each other', () => {
  const rs = result('edits', [
    upload('source-A', 'attach-A'),
    upload('source-other', 'attach-other')
  ])
  const graph = project(rs)
  const first = attachmentPreviewOrigin(graph, ctx, file('attach-A'))
  const second = attachmentPreviewOrigin(graph, ctx, file('attach-other'))
  expect(first).toEqual({ runId: 'edits', assetId: 'source-A' })
  expect(second).toEqual({ runId: 'edits', assetId: 'source-other' })
  const original = imagePreviewReference(graph, first!)!
  expect(imagePreviewTrail(graph, original.id).map((n) => n.result.items[0].assetId)).toEqual([
    'source-A',
    'out-edits'
  ])
  expect(attachmentPreviewOrigin(graph, ctx, file())).toBeUndefined()
  expect(
    attachmentPreviewOrigin(graph, { ...ctx, messageId: 'another-turn' }, file('attach-A'))
  ).toBeUndefined()
  expect(
    attachmentPreviewOrigin(graph, { ...ctx, sessionId: 'another-session' }, file('attach-A'))
  ).toBeUndefined()
})
test('a canvas attachment opens the recorded original and its derivative, including a hidden source, but not an unrelated equal-pixel file', () => {
  const A = result('original'),
    B = result(
      'edited',
      [{ ...asset('ref'), sourceImage: { runId: 'original', assetId: 'out-original' } }],
      2
    ),
    unrelated = result('new', [], 3)
  const graph = project(A, B, unrelated)
  const sourceImage = { runId: 'original', assetId: 'out-original' }
  const ref = attachmentPreviewOrigin(graph, ctx, { ...file(), sourceImage })
  expect(ref).toEqual(sourceImage)
  expect(
    imagePreviewTrail(graph, imagePreviewReference(graph, ref!)!.id).map((n) => n.result.runId)
  ).toEqual(['original', 'edited'])
  expect(
    attachmentPreviewOrigin(graph, ctx, {
      ...file(),
      sourceImage: { runId: 'new', assetId: 'out-new' }
    })
  ).toBeUndefined()
  expect(
    attachmentPreviewOrigin(graph, ctx, {
      ...file(),
      sourceImage: { runId: 'edited', assetId: 'nonexistent' }
    })
  ).toBeUndefined()
  const childOnly = project(B)
  const proxy = attachmentPreviewOrigin(childOnly, ctx, { ...file(), sourceImage })
  expect(proxy).toEqual({ runId: 'edited', assetId: 'ref' })
  expect(
    imagePreviewTrail(childOnly, imagePreviewReference(childOnly, proxy!)!.id).at(-1)?.result.runId
  ).toBe('edited')
})
test('ambiguous bindings, out-of-turn bindings and plain files retain same-message attachment navigation', () => {
  const graph = project(result('a', [upload('first', 'duplicate'), upload('second', 'duplicate')]))
  expect(attachmentPreviewOrigin(graph, ctx, file('duplicate'))).toBeUndefined()
  expect(
    attachmentPreviewOrigin(graph, { ...ctx, runId: 'nonmatching' }, file('duplicate'))
  ).toBeUndefined()
  expect(
    attachmentPreviewOrigin(graph, ctx, { ...file('duplicate'), type: 'text/plain' })
  ).toBeUndefined()
  const old = project(result('old', [asset('old-unbound')]))
  expect(attachmentPreviewOrigin(old, ctx, file('old-unbound'))).toBeUndefined()
})
