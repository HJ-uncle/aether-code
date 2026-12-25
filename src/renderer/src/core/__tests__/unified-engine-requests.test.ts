import { afterEach, expect, it, vi } from 'vitest'
import { request, startStream } from '../engine/client'
import { getStreamOwner } from '../engine/stream-owner'

vi.mock('../engine/source', () => ({
  getEngineSource: () => 42,
  getExpectedEngine: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:8080' })
}))
afterEach(() => vi.unstubAllGlobals())

it('normalizes legacy renderer inputs without changing the Agent or stream owner', async () => {
  const http = vi.fn(), start = vi.fn()
  vi.stubGlobal('window', { aether: { engine: { request: http, stream: { start } } } })
  await request({ method: 'GET', path: '/git/status', toolProfile: 'code' })
  expect(http).toHaveBeenCalledWith(expect.objectContaining({ toolProfile: 'general' }))
  const body = { sessionId: 'session-without-prefix', agentId: 'builtin:developer' }
  await startStream({ path: '/chat', body, streamId: 'run', toolProfile: 'code' })
  await startStream({ path: '/chat/stream', body: undefined, query: { sessionId: body.sessionId }, streamId: 'resume' })
  expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ toolProfile: 'general', body }))
  expect(start).toHaveBeenNthCalledWith(2, expect.objectContaining({ toolProfile: 'general' }))
  for (const id of ['run', 'resume']) {
    expect(getStreamOwner(id, 42)).toEqual({ source: 42, sessionId: body.sessionId })
    expect(getStreamOwner(id, 43)).toBeUndefined()
  }
})
