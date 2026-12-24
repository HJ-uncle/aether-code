type Cleanup = () => void | Promise<unknown>

interface ShutdownActions {
  prepareUpdateExit(): Promise<boolean>
  cancelPendingEngineConnection: Cleanup
  abortAllStreams: Cleanup
  getWindows(): Array<{
    isDestroyed(): boolean
    once(event: 'closed', listener: () => void): unknown
    close(): void
  }>
  owned: Record<string, Cleanup>
  disposeBackgroundUtility: Cleanup
  disposeLsp: Cleanup
  stopEngine: Cleanup
  finishUpdateExit(clean: boolean): void
  quit(): void
}

export interface ShutdownReceipt {
  prepared: boolean
  clean: boolean
  timedOut: boolean
  failures: string[]
}

async function shutdown(actions: ShutdownActions): Promise<ShutdownReceipt> {
  const failures: string[] = []
  let prepared = false
  let timedOut = false
  const run = async (step: string, action: Cleanup): Promise<void> => {
    try {
      await action()
    } catch (error) {
      failures.push(step)
      console.error(`[shutdown] ${step} failed:`, error)
    }
  }

  async function cleanup(): Promise<void> {
    await run('prepareUpdateExit', async () => {
      prepared = (await actions.prepareUpdateExit()) === true
    })
    await run('cancelPendingEngineConnection', actions.cancelPendingEngineConnection)
    await run('abortAllStreams', actions.abortAllStreams)
    // Renderer beforeunload/pagehide must flush edits before we take the store queue tails.
    await run('getWindows', async () => {
      await Promise.all(
        actions.getWindows().map((win, index) =>
          run(`window:${index}`, () => {
            if (win.isDestroyed()) return
            return new Promise<void>((resolve) => {
              win.once('closed', resolve)
              win.close()
            })
          })
        )
      )
    })
    // Remote PTYs still need engine credentials. Drain all owners before stopping the engine.
    await Promise.all(Object.entries(actions.owned).map(([step, action]) => run(step, action)))
    // Canvas and other owners can enqueue their final writes on the utility.
    await run('disposeBackgroundUtility', actions.disposeBackgroundUtility)
    await run('disposeLsp', actions.disposeLsp)
    await run('stopEngine', actions.stopEngine)
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      console.error('[shutdown] cleanup deadline exceeded')
      resolve()
    }, 25_000)
  })
  await Promise.race([run('cleanup', cleanup), deadline])
  clearTimeout(timer)
  // A late completion must never change the verdict or initiate another update.
  return { prepared, clean: !timedOut && failures.length === 0, timedOut, failures: [...failures] }
}

export function createShutdownHandler(actions: ShutdownActions) {
  let pending: Promise<ShutdownReceipt> | undefined
  let complete = false
  return (event: { preventDefault(): void }): Promise<ShutdownReceipt> | undefined => {
    if (complete) return
    event.preventDefault()
    // Publish the flight before invoking hooks that may synchronously re-enter app.quit().
    pending ??= Promise.resolve()
      .then(() => shutdown(actions))
      .then((receipt) => {
        try {
          actions.finishUpdateExit(receipt.prepared && receipt.clean)
        } catch (error) {
          console.error('[shutdown] finishUpdateExit failed:', error)
        }
        complete = true
        actions.quit()
        return receipt
      })
    return pending
  }
}
