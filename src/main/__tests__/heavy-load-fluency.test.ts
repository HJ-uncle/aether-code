import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CanvasBoardStore,
  CanvasBoardValidationError,
  canvasBoardFilePath,
  validateAndSerializeCanvasBoard,
  writeCanvasBoardAtomically
} from '../canvas-board-store'
import { resetRipgrepResolverCache, resolveRipgrepExecutableAsync } from '../search/rg-resolver'

const tempDirs: string[] = []

afterEach(async () => {
  resetRipgrepResolverCache()
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('P3 Batch 3: CanvasBoardStore offloaded validation/write & fallback', () => {
  it('delegates string writes to offloadWrite while preserving per-key ordering and flush', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aether-canvas-offload-'))
    tempDirs.push(dir)
    const calls: string[] = []
    const store = new CanvasBoardStore(dir, {
      offloadWrite: (directory, key, payload) => {
        calls.push(key)
        return (async () => {
          const serialized = validateAndSerializeCanvasBoard(payload)
          await writeCanvasBoardAtomically(directory, key, serialized)
        })()
      }
    })

    const payload = JSON.stringify({ v: 1, nodes: [{ id: 'n1', kind: 'note' }] })
    await store.write('board:1', payload)
    await store.flush()

    expect(calls).toEqual(['board:1'])
    const onDisk = await readFile(canvasBoardFilePath(dir, 'board:1'), 'utf8')
    expect(onDisk).toBe(payload)
  })

  it('falls back transparently to main-process atomic write when offload crashes, without retrying validation errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aether-canvas-fallback-'))
    tempDirs.push(dir)
    const offload = vi.fn((_dir: string, _key: string, payload: string) => {
      if (payload.includes('invalid')) {
        return Promise.reject(new CanvasBoardValidationError('画布格式无效'))
      }
      return Promise.reject(new Error('utility crashed'))
    })
    const store = new CanvasBoardStore(dir, { offloadWrite: offload })

    const valid = JSON.stringify({ v: 1, nodes: [{ id: 'ok' }] })
    await store.write('board:crash', valid)
    const saved = await readFile(canvasBoardFilePath(dir, 'board:crash'), 'utf8')
    expect(saved).toBe(valid)

    await expect(store.write('board:bad', '{"invalid":true}')).rejects.toThrow('画布格式无效')
    expect(offload).toHaveBeenCalledTimes(2)
  })
})

describe('P3 Batch 3: Async ripgrep resolver', () => {
  it('resolves asynchronously and deduplicates concurrent probes', async () => {
    const [a, b] = await Promise.all([resolveRipgrepExecutableAsync(), resolveRipgrepExecutableAsync()])
    expect(a).toEqual(b)
  })
})
