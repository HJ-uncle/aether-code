/** Pure reference selection: newest snapshots only, with a strict request bound. */
import { expect, test } from '@playwright/test'
import type { FinalResult } from '../src/shared/final-result'
import type { CanvasImage } from '../src/renderer/src/features/canvas/canvas-board'
import { referenceThumbnailsToPrewarm } from '../src/renderer/src/features/canvas/canvas-reference-warmup'

function node(id: string, runSeq: number | undefined, input = true, publishedAt = runSeq ?? 0): CanvasImage {
  const result: FinalResult = { schemaVersion: 1, sessionId: 'room', runId: `run-${id}`, turnId: `turn-${id}`,
    assistantMessageId: `answer-${id}`, text: '', publishedAt,
    items: [{ id, assetId: id, name: `${id}.png`, path: `${id}.png`, mimeType: 'image/png', size: 1, sha256: 'a'.repeat(64), kind: 'image' }] }
  return { id, kind: 'image', result, runSeq, input: input ? true : undefined, x: 0, y: 0, width: 100, height: 100 }
}

test('only the newest sixteen reference snapshots are prewarmed', () => {
  const nodes = Array.from({ length: 18 }, (_, index) => node(`reference-${index + 1}`, index + 1))
  nodes.push(node('not-a-reference', 100, false))
  expect(referenceThumbnailsToPrewarm(nodes).map(item => item.id)).toEqual(
    Array.from({ length: 16 }, (_, index) => `reference-${18 - index}`)
  )
})

test('snapshot order falls back to publication time and does not mutate the board', () => {
  const nodes = [node('older', undefined, true, 10), node('newer', undefined, true, 20)]
  const before = [...nodes]
  expect(referenceThumbnailsToPrewarm(nodes).map(item => item.id)).toEqual(['newer', 'older'])
  expect(nodes).toEqual(before)
})
