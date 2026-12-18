import { createServer, type Server, type Socket } from 'node:net'
import { acquireUpdateGate, inspectUpdateBlocker } from './readiness'

// A local installer requests a normal quit, never permission to replace files.
// The installer independently waits for all application processes to disappear.
export function listenForInstaller(
  quit: () => void,
  closing: () => boolean,
  pipe = '\\\\.\\pipe\\aether-code-setup-v1',
  executable = process.execPath
): Server {
  let pending = false
  const server = createServer((socket: Socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(16000, () => socket.destroy())
    let request = ''
    socket.setEncoding('utf8')
    socket.on('data', function read(chunk) {
      request += chunk
      if (request.length > 32768) return void socket.destroy()
      if (!request.includes('\n')) return
      socket.off('data', read)
      if (request.trimEnd().toLowerCase() !== executable.toLowerCase() || pending || closing()) {
        socket.end('unknown\n')
        return
      }
      pending = true
      const controller = new AbortController()
      socket.once('close', () => controller.abort())
      void (async () => {
        let release: (() => void) | undefined
        try {
          // Do not even briefly freeze an active task. Recheck under the gate
          // before quitting to cover jobs submitted during the first check.
          const blocker = await inspectUpdateBlocker()
          if (controller.signal.aborted || closing()) return
          if (blocker) {
            socket.end(blocker.startsWith('无法确认') ? 'unknown\n' : 'busy\n')
            return
          }
          release = await acquireUpdateGate(controller.signal)
          if (controller.signal.aborted || socket.destroyed || closing()) return
          socket.end('closing\n')
          quit()
          release = undefined // normal shutdown owns the gate until process exit
        } catch {
          if (!socket.writableEnded) socket.end('unknown\n')
        } finally {
          release?.()
          pending = false
          if (!socket.writableEnded) socket.end('unknown\n')
        }
      })()
    })
  })
  server.maxConnections = 4
  server.on('error', () => console.warn('[updates] 安装协调不可用，请手动退出后安装。'))
  server.listen(pipe).unref()
  return server
}
