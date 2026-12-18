/** One lane per store. Never interrupt an admitted command or bypass its repository lease. */
export function createGitQueryLane() {
  type Job = { start: () => void; promise: Promise<unknown> }
  const foreground: Job[] = []
  const background: Job[] = []
  const flights = new Map<string, Job>()
  let running = false
  let revision = 0

  function pump(): void {
    if (running) return
    const job = foreground.shift() ?? background.shift()
    if (!job) return
    running = true
    job.start()
  }

  function schedule<T>(run: () => Promise<T>, low = false, key?: string): Promise<T> {
    const pending = key && flights.get(key)
    if (pending) {
      const index = background.indexOf(pending)
      if (!low && index !== -1) foreground.push(...background.splice(index, 1))
      return pending.promise as Promise<T>
    }
    let start!: () => void
    const promise = new Promise<T>((resolve, reject) => {
      start = () => {
        void Promise.resolve().then(run).finally(() => {
          if (key && flights.get(key) === job) flights.delete(key)
          running = false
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
    get busy() { return running },
    get revision() { return revision },
    invalidate() {
      revision++
      flights.clear()
    }
  }
}
