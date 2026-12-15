import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { observeProcessLifecycle, ProcessStopError } from '../process-lifecycle'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('process-lifecycle two-layer shutdown', () => {
  it('exits cleanly via stdin EOF graceful shutdown', async () => {
    const script = [
      'process.stdin.resume();',
      'process.stdin.once("end", () => { console.log("GRACEFUL_CLEANUP_OK"); process.exit(0); });',
      'console.log("READY");',
      'setInterval(() => {}, 1000);',
    ].join('')

    const child = spawn(process.execPath, ['-e', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lifecycle = observeProcessLifecycle(child)

    let output = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for READY')), 5000)
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
        if (output.includes('READY')) {
          clearTimeout(timer)
          resolve()
        }
      })
    })

    const receipt = await lifecycle.stop(3000, 3000)
    expect(receipt.exitCode).toBe(0)
    expect(receipt.forced).toBe(false)
    expect(output).toContain('GRACEFUL_CLEANUP_OK')
  })

  it.skipIf(process.platform !== 'win32')(
    'kills entire Windows process tree on timeout without leaving orphan grandchildren',
    async () => {
      const script = [
        'const { spawn } = require("node:child_process");',
        'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });',
        'console.log("GRAND_PID=" + grand.pid);',
        'process.stdin.resume();',
        'setInterval(() => {}, 1000);',
      ].join('')

      const child = spawn(process.execPath, ['-e', script], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const lifecycle = observeProcessLifecycle(child)

      const grandPid = await new Promise<number>((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => reject(new Error('Timed out waiting for GRAND_PID')), 5000)
        child.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8')
          const match = /GRAND_PID=(\d+)/.exec(buf)
          if (match) {
            clearTimeout(timer)
            resolve(Number(match[1]))
          }
        })
      })

      expect(isPidAlive(grandPid)).toBe(true)

      let caught: unknown = null
      try {
        await lifecycle.stop(300, 3000)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ProcessStopError)
      expect((caught as ProcessStopError).receipt.forced).toBe(true)

      const deadline = Date.now() + 5000
      while (Date.now() < deadline && isPidAlive(grandPid)) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(isPidAlive(grandPid)).toBe(false)
    }
  )
})
