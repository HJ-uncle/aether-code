/** Pure request registry: cancellation is scoped to a renderer and its request ID. */
import { expect, test } from '@playwright/test'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { ResultThumbnailRequests } from '../src/main/engine/result-thumbnail-requests'

function sender(id: number): WebContents {
  return Object.assign(new EventEmitter(), { id }) as unknown as WebContents
}

const abort = new DOMException('已取消', 'AbortError')

test('cancel aborts the matching request and is recognized after it leaves the active registry', () => {
  const requests = new ResultThumbnailRequests(), owner = sender(7)
  const signal = requests.register('thumb_1', owner)
  expect(signal?.aborted).toBe(false)
  expect(requests.cancel('thumb_1', 8)).toBe(false)
  expect(signal?.aborted).toBe(false)
  expect(requests.cancel('thumb_1', 7)).toBe(true)
  expect(signal?.aborted).toBe(true)
  expect(requests.wasCancelled('thumb_1', 7, abort, signal)).toBe(true)
  expect(requests.wasCancelled('thumb_1', 8, abort, signal)).toBe(false)
  expect(requests.cancel('thumb_1', 7)).toBe(false)
  requests.release('thumb_1', 7, signal)
  expect(requests.wasCancelled('thumb_1', 7, abort, signal)).toBe(false)
})

test('one viewer cannot cancel another viewer using the same request ID', () => {
  const requests = new ResultThumbnailRequests(), first = sender(1), second = sender(2)
  const firstSignal = requests.register('shared-id', first), secondSignal = requests.register('shared-id', second)
  requests.cancel('shared-id', 1)
  expect(firstSignal?.aborted).toBe(true)
  expect(secondSignal?.aborted).toBe(false)
  requests.release('shared-id', 1, firstSignal)
  expect(secondSignal?.aborted).toBe(false)
  requests.release('shared-id', 2, secondSignal)
  expect(secondSignal?.aborted).toBe(true)
  expect(requests.wasCancelled('shared-id', 2, abort, secondSignal)).toBe(false)
})

test('destroying a renderer aborts its requests and request IDs are bounded', () => {
  const requests = new ResultThumbnailRequests(), owner = sender(3)
  const signal = requests.register('thumb_3', owner)
  owner.emit('destroyed')
  expect(signal?.aborted).toBe(true)
  expect(requests.wasCancelled('thumb_3', 3, abort, signal)).toBe(true)
  expect(() => requests.register('../another-request', owner)).toThrow('成果缩略图请求标识无效')
  expect(requests.register(undefined, owner)).toBeUndefined()
})

test('a superseded request cannot release or report cancellation for its replacement', () => {
  const requests = new ResultThumbnailRequests(), owner = sender(4)
  const previous = requests.register('same-id', owner)
  const current = requests.register('same-id', owner)
  expect(previous?.aborted).toBe(true)
  expect(current?.aborted).toBe(false)
  requests.release('same-id', 4, previous)
  expect(current?.aborted).toBe(false)
  expect(requests.cancel('same-id', 4)).toBe(true)
  expect(requests.wasCancelled('same-id', 4, abort, previous)).toBe(false)
  expect(requests.wasCancelled('same-id', 4, abort, current)).toBe(true)
  requests.release('same-id', 4, previous)
  expect(requests.wasCancelled('same-id', 4, abort, current)).toBe(true)
  requests.release('same-id', 4, current)
  expect(requests.wasCancelled('same-id', 4, abort, current)).toBe(false)
})
