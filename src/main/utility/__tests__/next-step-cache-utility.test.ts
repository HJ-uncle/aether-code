import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { attachBackgroundUtilityRuntime, type UtilityParentPort, type UtilityParentPortEvent } from '../background-utility'
import type { MainToUtilityMessage, UtilityToMainMessage } from '../protocol'

const tempDirs: string[] = []

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-utility-next-step-'))
  tempDirs.push(dir)
  return path.join(dir, 'next-step-recommendations.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('background-utility next-step-cache offload', () => {
  it('handles init, write, read, invalidate, delete-session, and shutdown off the main process', () => {
    const received: UtilityToMainMessage[] = []
    const listeners: Array<(ev: UtilityParentPortEvent) => void> = []
    const parentPort: UtilityParentPort = {
      postMessage(message) {
        received.push(message)
      },
      on(_event, listener) {
        listeners.push(listener)
      },
      removeListener(_event, listener) {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }
    const send = (data: MainToUtilityMessage): void => {
      for (const listener of [...listeners]) listener({ data })
    }

    const dbPath = makeTempDb()
    const runtime = attachBackgroundUtilityRuntime(parentPort)
    try {
      const target = {
        engineScope: 'embedded',
        sessionId: 'sess-1',
        answerKey: 'ans-1'
      }
      send({ type: 'next-step-cache-init', dbPath })
      send({
        type: 'next-step-cache-write',
        target,
        items: [{ id: '1', label: '继续验证', userMessage: '请运行测试' }]
      })
      send({ type: 'next-step-cache-read', requestId: 'r1', target })

      const firstReply = received.find(
        (m): m is Extract<UtilityToMainMessage, { type: 'next-step-cache-read-result' }> =>
          m.type === 'next-step-cache-read-result' && m.requestId === 'r1'
      )
      expect(firstReply?.result).toEqual({
        hit: true,
        status: 'active',
        items: [{ id: '1', label: '继续验证', userMessage: '请运行测试' }]
      })

      send({ type: 'next-step-cache-invalidate', target })
      send({ type: 'next-step-cache-read', requestId: 'r2', target })
      const secondReply = received.find(
        (m): m is Extract<UtilityToMainMessage, { type: 'next-step-cache-read-result' }> =>
          m.type === 'next-step-cache-read-result' && m.requestId === 'r2'
      )
      expect(secondReply?.result).toEqual({
        hit: true,
        status: 'invalidated',
        items: []
      })

      send({ type: 'next-step-cache-delete-session', engineScope: 'embedded', sessionId: 'sess-1' })
      send({ type: 'next-step-cache-read', requestId: 'r3', target })
      const thirdReply = received.find(
        (m): m is Extract<UtilityToMainMessage, { type: 'next-step-cache-read-result' }> =>
          m.type === 'next-step-cache-read-result' && m.requestId === 'r3'
      )
      expect(thirdReply?.result).toEqual({ hit: false })
    } finally {
      runtime.dispose()
    }
  })
})
