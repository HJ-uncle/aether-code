/** A visible monitor gets periodic resource reads. Hidden pages cancel pending
 * publication and the next tick; manual refresh still owns the storage scan. */
export function createManualDiagnosticsReader<T>(options: {
  current: () => boolean
  read: (refresh: boolean, storageOnly: boolean) => Promise<T>
  publish: (value: T) => void
  error: (cause: unknown) => void
  busy: (value: boolean) => void
  intervalMs?: number
  schedule?: (callback: () => void, delay: number) => unknown
  cancel?: (timer: unknown) => void
}) {
  let visible = false, disposed = false, generation = 0
  let pending: Promise<void> | undefined
  let timer: unknown
  const schedule = options.schedule ?? ((callback: () => void, delay: number) => setTimeout(callback, delay))
  const cancel = options.cancel ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))
  const live = () => !disposed && visible && options.current()
  const clearTimer = (): void => {
    if (timer === undefined) return
    cancel(timer)
    timer = undefined
  }
  const arm = (): void => {
    clearTimer()
    if (!live() || pending || !options.intervalMs) return
    const epoch = generation
    timer = schedule(() => {
      timer = undefined
      if (live() && epoch === generation) void read(false)
    }, options.intervalMs)
  }
  const read = (refresh: boolean, storageOnly = false): Promise<void> => {
    if (!live()) return Promise.resolve()
    if (pending) return pending
    clearTimer()
    const epoch = generation
    options.busy(true)
    pending = Promise.resolve().then(async () => {
      if (!live() || epoch !== generation) return
      try {
        const value = await options.read(refresh, storageOnly)
        if (live() && epoch === generation) options.publish(value)
      } catch (cause) {
        if (live() && epoch === generation) options.error(cause)
      }
    }).finally(() => {
      pending = undefined
      if (!disposed && options.current()) options.busy(false)
      if (live() && epoch !== generation) void read(false)
      else arm()
    })
    return pending
  }
  return {
    setVisible(value: boolean) {
      if (disposed || visible === value) return
      visible = value
      clearTimer()
      if (!value) {
        generation++
        return
      }
      void read(false)
    },
    refresh: () => read(true),
    refreshStorage: () => read(false, true),
    dispose() { disposed = true; visible = false; clearTimer(); generation++ }
  }
}
