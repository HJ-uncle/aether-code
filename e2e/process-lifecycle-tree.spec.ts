/**
 * 进程生命周期与进程树清理测试：
 * 1. 第一防线（优雅关闭）：Windows 下通过 stdin EOF / IPC 触发子进程优雅清理并 exit(0)
 * 2. 第二防线（超时强杀进程树）：子进程忽略优雅关闭时，Windows 上通过 taskkill /T /F 连带杀掉孙进程，不留孤儿进程
 */
import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { observeProcessLifecycle, ProcessStopError } from '../src/main/engine/sdk/process-lifecycle'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.describe('process-lifecycle two-layer shutdown', () => {
  test('graceful shutdown via stdin EOF exits cleanly with code 0', async () => {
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

  test('timeout fallback kills entire Windows process tree without leaving orphan grandchildren', async () => {
    test.skip(process.platform !== 'win32', 'Windows-specific taskkill /T /F process tree verification')

    const script = [
      'const { spawn } = require("node:child_process");',
      'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });',
      'console.log("GRAND_PID=" + grand.pid);',
      // Deliberately ignore stdin end so graceful shutdown times out and triggers forced tree kill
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

    await expect.poll(() => isPidAlive(grandPid), { timeout: 5000 }).toBe(false)
  })
})
