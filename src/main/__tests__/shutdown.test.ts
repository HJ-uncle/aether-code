import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createShutdownHandler } from '../shutdown'

const setup = vi.fn(() => {
  const trace: string[] = []
  const step = (name: string): ReturnType<typeof vi.fn<() => void>> =>
    vi.fn(() => {
      trace.push(name)
    })
  let closed: () => void = () => {
    throw new Error('no closed listener')
  }
  const win = {
    isDestroyed: () => false,
    once: (_: 'closed', listener: () => void) => {
      closed = listener
    },
    close: vi.fn(() => {
      trace.push('close')
      closed()
    })
  }
  const actions = {
    prepareUpdateExit: vi.fn(async () => {
      trace.push('prepare')
      return true
    }),
    cancelPendingEngineConnection: step('cancel'),
    abortAllStreams: step('abort'),
    getWindows: () => [win, { ...win, isDestroyed: () => true }],
    owned: { terminals: step('terminals'), canvas: step('canvas') },
    disposeBackgroundUtility: step('utility'),
    disposeLsp: step('lsp'),
    stopEngine: step('engine'),
    finishUpdateExit: vi.fn((clean: boolean) => {
      trace.push(`finish:${clean}`)
    }),
    quit: step('quit')
  }
  const event = { preventDefault: vi.fn() }
  const beforeQuit = createShutdownHandler(actions)
  return { actions, event, trace, win, close: () => closed(), quit: () => beforeQuit(event) }
})

describe('before-quit', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('shares one flight, waits for renderer edits and all owners, then lets app.quit through', async () => {
    const { actions, event, trace, win, close, quit } = setup()
    win.close.mockImplementation(() => {
      trace.push('close')
      quit()
    })
    let drain!: () => void
    actions.owned.terminals.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          trace.push('terminals')
          drain = resolve
        })
    )
    actions.quit.mockImplementation(() => {
      trace.push('quit')
      expect(quit()).toBeUndefined()
    })
    const first = quit()
    expect(quit()).toBe(first)
    await vi.advanceTimersByTimeAsync(0)
    expect(trace).toEqual(['prepare', 'cancel', 'abort', 'close'])
    close()
    await vi.advanceTimersByTimeAsync(0)
    expect(trace.slice(4)).toEqual(['terminals', 'canvas'])
    expect(actions.disposeBackgroundUtility).not.toHaveBeenCalled()
    drain()
    expect(await first).toEqual({ prepared: true, clean: true, timedOut: false, failures: [] })
    expect(trace.slice(6)).toEqual(['utility', 'lsp', 'engine', 'finish:true', 'quit'])
    expect(event.preventDefault).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not install when preparation returns false even after clean shutdown', async () => {
    const { actions, quit } = setup()
    actions.prepareUpdateExit.mockResolvedValue(false)
    expect(await quit()).toMatchObject({ prepared: false, clean: true })
    expect(actions.finishUpdateExit).toHaveBeenCalledWith(false)
    expect(actions.quit).toHaveBeenCalledOnce()
  })

  it('keeps normal exit available on errors from either update hook', async () => {
    const { actions, quit } = setup()
    actions.prepareUpdateExit.mockRejectedValue(new Error('unavailable'))
    actions.finishUpdateExit.mockImplementation(() => {
      throw new Error('finish')
    })
    expect(await quit()).toMatchObject({
      prepared: false,
      clean: false,
      failures: ['prepareUpdateExit']
    })
    expect(actions.finishUpdateExit).toHaveBeenCalledWith(false)
    expect(actions.stopEngine).toHaveBeenCalledOnce()
    expect(actions.quit).toHaveBeenCalledOnce()
  })

  it('records sync and async errors without skipping later cleanup', async () => {
    const { actions, quit } = setup()
    actions.owned.terminals.mockImplementation(() => {
      throw new Error('sync')
    })
    actions.owned.canvas.mockImplementation(async () => {
      throw new Error('async')
    })
    actions.disposeLsp.mockImplementation(() => {
      throw new Error('lsp')
    })
    actions.stopEngine.mockImplementation(async () => {
      throw new Error('engine')
    })
    expect(await quit()).toEqual({
      prepared: true,
      clean: false,
      timedOut: false,
      failures: ['terminals', 'canvas', 'disposeLsp', 'stopEngine']
    })
    expect(actions.finishUpdateExit).toHaveBeenCalledWith(false)
    expect(actions.quit).toHaveBeenCalledOnce()
  })

  it('uses a single 25s budget including preparation and ignores late success', async () => {
    const { actions, win, quit, close } = setup()
    actions.prepareUpdateExit.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(true), 1000))
    )
    win.close.mockImplementation(() => {})
    const result = quit()
    await vi.advanceTimersByTimeAsync(24_999)
    expect(actions.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toEqual({ prepared: true, clean: false, timedOut: true, failures: [] })
    close()
    await vi.advanceTimersByTimeAsync(0)
    expect(actions.finishUpdateExit.mock.calls).toEqual([[false]])
    expect(actions.quit).toHaveBeenCalledOnce()
  })
})
