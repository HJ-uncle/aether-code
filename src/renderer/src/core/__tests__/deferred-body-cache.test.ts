/** Deferred history bodies are shared across virtualized rows, but remain bounded. */
import { expect, test } from 'vitest'
import { clearDeferredMessageBodyCache, DeferredBodyCache, getCachedDeferredMessageContent, loadDeferredMessageContent } from '../engine/deferred-body-cache'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('concurrent body reads share one in-flight request and the resolved body', async () => {
  const cache = new DeferredBodyCache<string>({ maxEntries: 4, estimateBytes: value => value.length })
  const gate = deferred<string>()
  let calls = 0
  const load = () => { calls++; return gate.promise }
  const first = cache.load('body', load)
  const second = cache.load('body', load)
  expect(second).toBe(first)
  expect(calls).toBe(0)
  await Promise.resolve()
  expect(calls).toBe(1)
  gate.resolve('full history body')
  await expect(first).resolves.toBe('full history body')
  await expect(cache.load('body', load)).resolves.toBe('full history body')
  expect(calls).toBe(1)
  expect(cache.stats()).toMatchObject({ size: 1, pending: 0 })
})

test('failed body reads are not cached and can be retried', async () => {
  const cache = new DeferredBodyCache<number>()
  await expect(cache.load('body', async () => { throw new Error('offline') })).rejects.toThrow('offline')
  expect(cache.get('body')).toBeUndefined()
  await expect(cache.load('body', async () => 42)).resolves.toBe(42)
})

test('least recently used bodies are evicted by entry count', async () => {
  const cache = new DeferredBodyCache<number>({ maxEntries: 2 })
  await cache.load('a', async () => 1)
  await cache.load('b', async () => 2)
  expect(cache.get('a')).toBe(1)
  await cache.load('c', async () => 3)
  expect(cache.get('b')).toBeUndefined()
  expect(cache.get('a')).toBe(1)
  expect(cache.get('c')).toBe(3)
})

test('a body larger than the byte budget is returned but not retained', async () => {
  const cache = new DeferredBodyCache<string>({ maxEntries: 4, maxBytes: 4, estimateBytes: value => value.length })
  await expect(cache.load('large', async () => '12345')).resolves.toBe('12345')
  expect(cache.get('large')).toBeUndefined()
  expect(cache.stats().estimatedBytes).toBe(0)
})


test('exposes completed deferred message content to the conversation search snapshot', async () => {
  clearDeferredMessageBodyCache()
  const deferred = { sessionId: 'search-session', messageIds: ['user-1', 'assistant-1'], bytes: 32 }
  await expect(loadDeferredMessageContent(
    deferred,
    77,
    async (_sessionId, messageId) => messageId === 'user-1'
      ? { role: 'user', content: 'prompt' }
      : { role: 'assistant', content: 'answer containing KaTeX' },
    value => typeof value === 'string' ? value : ''
  )).resolves.toEqual({ content: 'prompt\n\nanswer containing KaTeX', thinking: '' })

  expect(getCachedDeferredMessageContent(deferred, 77)).toEqual({
    content: 'prompt\n\nanswer containing KaTeX',
    thinking: '',
    complete: true
  })
  clearDeferredMessageBodyCache()
})
