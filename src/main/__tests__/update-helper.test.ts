import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { expect, it } from 'vitest'
import {
  confirmHealthy,
  inspectInterruptedUpdate,
  isQuarantined,
  prepareHelper
} from '../updates/helper'

function sandbox(): string {
  const root = resolve('.e2e-tmp/update-helper')
  mkdirSync(root, { recursive: true })
  return mkdtempSync(join(root, 'test-'))
}

function journal(
  state: string,
  pending = true
): { directory: string; folder: string; marker: string; transaction: string; phase: string } {
  const directory = sandbox()
  const transaction = 'txn-abc123'
  const folder = join(directory, transaction)
  mkdirSync(folder)
  const marker = join(directory, 'pending-2.0.0.json')
  const phase = join(folder, 'phase')
  writeFileSync(join(folder, 'authorized'), '')
  writeFileSync(
    join(folder, 'transaction.json'),
    JSON.stringify({ app: process.execPath, directory, version: '2.0.0' })
  )
  if (state === 'rolled-back') writeFileSync(join(folder, 'rollback-started'), '2.0.0')
  if (pending) writeFileSync(marker, JSON.stringify({ transaction, app: process.execPath }))
  writeFileSync(phase, state)
  return { directory, folder, marker, transaction, phase }
}

it.each([
  'installing',
  'install-unknown',
  'failed',
  'verifying',
  'rollback-pending',
  'rolling-back',
  'rollback-unknown',
  'rollback-failed',
  'rollback-blocked',
  'unknown',
  ''
])('blocks %s on repeated boots without replay or false commit', async (state) => {
  const { directory } = journal(state)
  const reason = await inspectInterruptedUpdate(directory, '2.0.0')
  expect(reason).toContain('暂停更新')
  await confirmHealthy(directory, '2.0.0')
  expect(await inspectInterruptedUpdate(directory, '2.0.0')).toEqual(reason)
  expect(isQuarantined(directory, '2.0.0')).toBe(true)
})

it.each(['phase.tmp', 'transaction.json', 'healthy.json', 'rollback-started', 'cancelled'])(
  'refuses torn or contradictory %s',
  async (file) => {
    const { directory, folder } = journal('awaiting-health')
    writeFileSync(join(folder, file), '{')
    await confirmHealthy(directory, '2.0.0')
    expect(await inspectInterruptedUpdate(directory, '2.0.0')).toContain('暂停更新')
    expect(isQuarantined(directory, '2.0.0')).toBe(true)
  }
)

it('rejects orphan or missing receipts and tolerates a fresh directory', async () => {
  const { directory } = journal('awaiting-health', false)
  expect(await inspectInterruptedUpdate(directory, '2.0.0')).toContain('暂停更新')
  const empty = sandbox()
  expect(await inspectInterruptedUpdate(empty, '1.0.0')).toBeNull()
  writeFileSync(join(empty, 'pending-2.0.0.json'), '{')
  expect(await inspectInterruptedUpdate(empty, '1.0.0')).toContain('暂停更新')
})

it.each(['rolled-back', 'verification-failed', 'blocked'])(
  'keeps only the failed target isolated after %s',
  async (state) => {
    const { directory } = journal(state)
    expect(await inspectInterruptedUpdate(directory, '1.0.0')).toBeNull()
    expect(isQuarantined(directory, '2.0.0')).toBe(true)
  }
)

it('only commits a matching version, executable and awaiting-health transaction', async () => {
  const { directory, marker, phase, transaction } = journal('awaiting-health')
  expect(await inspectInterruptedUpdate(directory, '2.0.0')).toContain('等待新版本健康确认')
  expect(await inspectInterruptedUpdate(directory, '1.0.0')).toContain('暂停更新')
  writeFileSync(marker, JSON.stringify({ transaction, app: 'other-app' }))
  writeFileSync(phase, 'awaiting-health')
  await confirmHealthy(directory, '2.0.0')
  expect(isQuarantined(directory, '2.0.0')).toBe(true)
  writeFileSync(marker, JSON.stringify({ transaction, app: process.execPath }))
  writeFileSync(phase, 'rolled-back')
  await confirmHealthy(directory, '2.0.0')
  expect(isQuarantined(directory, '2.0.0')).toBe(true)
  writeFileSync(phase, 'awaiting-health')
  await confirmHealthy(directory, '1.0.0')
  expect(isQuarantined(directory, '2.0.0')).toBe(true)
  await confirmHealthy(directory, '2.0.0')
  expect(isQuarantined(directory, '2.0.0')).toBe(false)
  expect(await inspectInterruptedUpdate(directory, '2.0.0')).toBeNull()
  expect(await inspectInterruptedUpdate(directory, '3.0.0')).toBeNull()
})

it.runIf(process.platform === 'win32')(
  'rejects an unsigned isolated helper before its launch',
  async () => {
    const directory = sandbox()
    const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    const output = join(directory, 'update-helper.exe')
    execFileSync(process.execPath, [resolve('scripts/build-update-helper.mjs'), output])
    try {
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: directory })
      await expect(
        prepareHelper({
          directory,
          target: '',
          previous: '',
          targetSha512: '',
          previousVersion: '1.0.0',
          previousSha512: '',
          publisher: 'CN=Test',
          restart: false,
          version: '2.0.0'
        })
      ).rejects.toThrow('更新助手签名无效')
    } finally {
      if (original) Object.defineProperty(process, 'resourcesPath', original)
      else Reflect.deleteProperty(process, 'resourcesPath')
    }
  },
  20000
)

it.runIf(process.platform === 'win32')(
  'runs the transaction against an isolated simulated host only',
  () => {
    const cwd = sandbox()
    const exe = join(cwd, 'simulation.exe')
    execFileSync(
      join(process.env.SystemRoot!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      [
        '/nologo',
        '/warnaserror+',
        '/reference:System.Web.Extensions.dll',
        `/out:${exe}`,
        resolve('native/update-helper/Transaction.cs'),
        resolve('native/update-helper/Simulation.cs')
      ],
      { cwd }
    )
    execFileSync(exe, [], { cwd })
  },
  15000
)
