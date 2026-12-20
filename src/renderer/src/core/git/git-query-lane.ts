/** One lane per store. Never interrupt an admitted command or bypass its repository lease. */
export function createGitQueryLane() {
  type Job = { start: (slot: 'foreground' | 'background') => void; promise: Promise<unknown> }
  const foreground: Job[] = []
  const background: Job[] = []
  const flights = new Map<string, Job>()
  let foregroundRunning = false
  let backgroundRunning = false
  let revision = 0

  function pump(): void {
    if (!foregroundRunning && foreground.length > 0) {
      const job = foreground.shift()!
      foregroundRunning = true
      job.start('foreground')
    }
    if (!backgroundRunning && foreground.length === 0 && background.length > 0) {
      const job = background.shift()!
      backgroundRunning = true
      job.start('background')
    }
  }

  function schedule<T>(run: () => Promise<T>, low = false, key?: string): Promise<T> {
    const pending = key && flights.get(key)
    if (pending) {
      const index = background.indexOf(pending)
      if (!low && index !== -1) {
        foreground.push(...background.splice(index, 1))
        pump()
      }
      return pending.promise as Promise<T>
    }
    let start!: (slot: 'foreground' | 'background') => void
    const promise = new Promise<T>((resolve, reject) => {
      start = (slot) => {
        void Promise.resolve().then(run).finally(() => {
          if (key && flights.get(key) === job) flights.delete(key)
          if (slot === 'foreground') foregroundRunning = false
          else backgroundRunning = false
          pump()
        }).then(resolve, reject)
      }
    })
    const job = { start, promise }
    if (key) flights.set(key, job)
    const queue = low ? background : foreground
    queue.push(job)
    pump()
    return promise
  }

  return {
    schedule,
    get busy() { return foregroundRunning || backgroundRunning },
    get revision() { return revision },
    invalidate() {
      revision++
      flights.clear()
    }
  }
}
