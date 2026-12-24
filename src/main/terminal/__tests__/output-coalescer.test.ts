import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TerminalOutputCoalescer } from '../output-coalescer'

describe('TerminalOutputCoalescer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces high-frequency chunks into a single 16ms frame per terminal', () => {
    const delivered: Array<{ id: string; chunk: string }> = []
    const coalescer = new TerminalOutputCoalescer({
      flushIntervalMs: 16,
      emit: (id, chunk) => delivered.push({ id, chunk })
    })

    coalescer.push('term-1', 'hello ')
    coalescer.push('term-1', 'world')
    coalescer.push('term-2', 'other')

    expect(delivered).toHaveLength(0)

    vi.advanceTimersByTime(16)

    expect(delivered).toEqual([
      { id: 'term-1', chunk: 'hello world' },
      { id: 'term-2', chunk: 'other' }
    ])
  })

  it('flushes immediately once accumulated chunk reaches the 64 KiB threshold', () => {
    const delivered: Array<{ id: string; chunk: string }> = []
    const coalescer = new TerminalOutputCoalescer({
      flushIntervalMs: 16,
      immediateFlushChars: 4096,
      maxBufferedChars: 16384,
      emit: (id, chunk) => delivered.push({ id, chunk })
    })

    coalescer.push('term-1', 'a'.repeat(2048))
    expect(delivered).toHaveLength(0)

    coalescer.push('term-1', 'b'.repeat(2048))
    expect(delivered).toHaveLength(1)
    expect(delivered[0].chunk.length).toBe(4096)
  })

  it('truncates extreme bursts to maxBufferedChars while preserving latest tail output', () => {
    const delivered: Array<{ id: string; chunk: string }> = []
    const coalescer = new TerminalOutputCoalescer({
      flushIntervalMs: 16,
      immediateFlushChars: 4096,
      maxBufferedChars: 8192,
      emit: (id, chunk) => delivered.push({ id, chunk })
    })

    coalescer.push('term-1', `${'x'.repeat(12000)}TAIL_MARKER`)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].chunk).toContain('已省略中间部分')
    expect(delivered[0].chunk.endsWith('TAIL_MARKER')).toBe(true)
  })

  it('synchronously flushes pending chunks in order before exit and supports drop', () => {
    const delivered: string[] = []
    const coalescer = new TerminalOutputCoalescer({
      flushIntervalMs: 16,
      emit: (id, chunk) => delivered.push(`data:${id}:${chunk}`)
    })

    coalescer.push('term-1', 'final-line\r\n')
    coalescer.flush('term-1')
    delivered.push('exit:term-1')

    expect(delivered).toEqual(['data:term-1:final-line\r\n', 'exit:term-1'])

    coalescer.push('term-2', 'discarded')
    coalescer.drop('term-2')
    vi.advanceTimersByTime(50)
    expect(delivered).toHaveLength(2)
  })
})
