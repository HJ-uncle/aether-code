import { afterEach, expect, test, vi } from 'vitest'

const { requestMock } = vi.hoisted(() => ({
  requestMock: vi.fn()
}))

vi.mock('../engine/client', () => ({
  request: requestMock
}))

import {
  acknowledgeSteer,
  clearSessionSteers,
  getPendingSteers,
  sendSteer,
  subscribeSteerQueue
} from '../engine/steer-queue'

afterEach(() => {
  requestMock.mockReset()
  clearSessionSteers('child-session-1')
})

test('getPendingSteers returns a reference-stable empty snapshot for empty or missing session ids', () => {
  const empty = getPendingSteers('')
  expect(empty).toEqual([])
  expect(getPendingSteers('')).toBe(empty)
  expect(getPendingSteers(undefined)).toBe(empty)
  expect(getPendingSteers(null)).toBe(empty)
  expect(getPendingSteers('unknown-session')).toBe(empty)
})

test('getPendingSteers keeps snapshot identity stable between mutations and returns to empty constant when cleared', async () => {
  requestMock.mockResolvedValue({ ok: true, code: 200, message: 'ok', data: null })
  const empty = getPendingSteers('')
  const notifications: number[] = []
  const unsubscribe = subscribeSteerQueue(() => notifications.push(Date.now()))

  try {
    const result = await sendSteer({
      sessionId: 'child-session-1',
      runId: 'run-1',
      message: '继续检查',
      toolProfile: 'general'
    })
    expect(result.outcome).toBe('queued')
    expect(notifications).toHaveLength(1)

    const queued = getPendingSteers('child-session-1')
    expect(queued).toHaveLength(1)
    expect(getPendingSteers('child-session-1')).toBe(queued)
    expect(getPendingSteers('')).toBe(empty)

    if (result.outcome === 'queued') {
      acknowledgeSteer('child-session-1', result.clientMessageId)
    }
    expect(notifications).toHaveLength(2)
    expect(getPendingSteers('child-session-1')).toBe(empty)
    expect(getPendingSteers('child-session-1')).toBe(getPendingSteers(''))
  } finally {
    unsubscribe()
  }
})

test('sendSteer serializes attachments using workspace path as name and filename as displayName', async () => {
  requestMock.mockResolvedValue({ ok: true, code: 200, message: 'ok', data: null })

  const result = await sendSteer({
    sessionId: 'child-session-1',
    runId: 'run-1',
    message: '这里的数字可以去掉',
    attachments: [{
      path: '.ae/attachments/image-123.png',
      name: 'image.png',
      type: 'image/png',
      size: 2048,
      attachmentId: 'att-1',
      referenceLabel: '图1'
    }],
    toolProfile: 'general'
  })

  expect(result.outcome).toBe('queued')
  expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
    method: 'POST',
    path: '/sessions/child-session-1/steer',
    body: expect.objectContaining({
      attachments: [{
        name: '.ae/attachments/image-123.png',
        type: 'image/png',
        displayName: 'image.png',
        size: 2048,
        attachmentId: 'att-1',
        referenceLabel: '图1'
      }]
    })
  }))
})
