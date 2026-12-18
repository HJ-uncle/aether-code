import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { initializeNativeDiagnostics } from '../native-diagnostics'

const app = new EventEmitter()
let profile: string
let marker: string
vi.mock('electron', () => ({
  get app() {
    return Object.assign(app, { getPath: () => profile, getVersion: () => '2.0.0' })
  },
  crashReporter: { start: vi.fn() }
}))

beforeEach(() => {
  const root = '.e2e-tmp/native-diagnostics'
  mkdirSync(root, { recursive: true })
  profile = mkdtempSync(join(root, 'profile-'))
  marker = join(profile, 'logs/native-run.json')
})
afterEach(() => {
  app.removeAllListeners()
  rmSync(profile, { recursive: true, force: true })
})

function start() {
  app.removeAllListeners()
  const existing = new Set(process.listeners('exit'))
  initializeNativeDiagnostics()
  const exit = process.listeners('exit').find(listener => !existing.has(listener))!
  process.off('exit', exit)
  return exit
}

function journal() {
  return readFileSync(join(profile, 'logs/native-processes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
}

it('records version, parent and final quit without treating a missing journal as a crash', () => {
  start()
  expect(journal()[0]).toMatchObject({ event: 'startup', version: '2.0.0', ppid: process.ppid })
  app.emit('quit', {}, 0)
  start()
  expect(journal()).toContainEqual(expect.objectContaining({ event: 'quit', exitCode: 0 }))
  expect(journal().some(row => row.event === 'previous-exit-unconfirmed')).toBe(false)
})

it('does not confirm cancellable quit stages, and keeps evidence independent of journal rotation', () => {
  start()
  app.emit('before-quit')
  app.emit('will-quit')
  const previous = JSON.parse(readFileSync(marker, 'utf8'))
  rmSync(join(profile, 'logs/native-processes.jsonl'))
  start()
  expect(journal().map(row => row.event)).toEqual(['startup', 'previous-exit-unconfirmed', 'crash-reporter-ready'])
  expect(journal()[1]).toMatchObject({ previousPid: process.pid, previousStartedAt: previous.startedAt, previousVersion: '2.0.0' })
})

it('accepts process exit as confirmation and retains the actual exit code', () => {
  const exit = start()
  exit(1)
  start()
  expect(journal()).toContainEqual(expect.objectContaining({ event: 'process-exit', exitCode: 1 }))
  expect(journal().some(row => row.event === 'previous-exit-unconfirmed')).toBe(false)
})

it('ignores a torn marker and does not clear a different run on late exit', () => {
  mkdirSync(join(profile, 'logs'))
  writeFileSync(marker, '{')
  const exit = start()
  expect(journal().map(row => row.event)).toEqual(['startup', 'crash-reporter-ready'])
  expect(JSON.parse(readFileSync(marker, 'utf8')).pid).toBe(process.pid)
  writeFileSync(marker, 'another run')
  exit(0)
  expect(readFileSync(marker, 'utf8')).toBe('another run')
})

it('allows startup and exit when the logs directory cannot be created', () => {
  writeFileSync(join(profile, 'logs'), '')
  const exit = start()
  app.emit('quit', {}, 0)
  exit(0)
})
