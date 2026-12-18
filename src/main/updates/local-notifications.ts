import { get } from 'node:https'
import type { ClientRequest } from 'node:http'

// A notification is just a hint. The manager still fetches the signed manifest itself.
export function subscribeLocalUpdates(base: string, ca: string, changed: () => void): () => void {
  const url = new URL('/events', base)
  if (
    !ca ||
    url.protocol !== 'https:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password
  )
    throw new Error('本机更新地址无效')
  let stopped = false
  let retry: NodeJS.Timeout | undefined
  let active: ClientRequest | undefined
  let delay = 1000
  function connect(): void {
    if (stopped) return
    const req = get(url, { ca, rejectUnauthorized: true, agent: false }, (response) => {
      if (response.statusCode !== 200 || response.headers['content-type'] !== 'text/event-stream') {
        response.destroy()
        return
      }
      delay = 1000
      let rest = ''
      response.setEncoding('utf8')
      response.on('error', () => req.destroy())
      response.on('data', (part: string) => {
        const lines = (rest + part).split('\n')
        rest = lines.pop() ?? ''
        if (rest.length > 128) return req.destroy()
        if (!stopped && lines.includes('data: check')) changed()
        return undefined
      })
    })
    active = req
    req.setTimeout(45000, () => req.destroy())
    req.on('error', () => req.destroy())
    req.once('close', () => {
      if (stopped) return
      retry = setTimeout(connect, delay).unref()
      delay = Math.min(delay * 2, 30000)
    })
  }
  connect()
  return () => {
    stopped = true
    clearTimeout(retry)
    active?.destroy()
  }
}
