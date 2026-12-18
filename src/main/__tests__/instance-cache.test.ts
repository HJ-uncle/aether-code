import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureLaunchInstance } from '../instance-profile'

const app = vi.hoisted(() => ({ isPackaged: true, getPath: () => 'profile', setPath: vi.fn() }))
vi.mock('electron', () => ({ app }))

describe('bundled runtime cache for launch profiles', () => {
  beforeEach(() => {
    app.isPackaged = true
    vi.stubEnv('PLAYWRIGHT_TEST', undefined)
    vi.stubEnv('AETHER_BUNDLED_RUNTIMES_DIR', undefined)
    vi.stubEnv('AETHER_DESKTOP_INSTANCE_ID', undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([['--user-data-dir=profile'], ['--user-data-dir', 'profile']])(
    'isolates packaged launches with %s',
    (...argv) => {
      configureLaunchInstance(argv)
      expect(process.env.AETHER_BUNDLED_RUNTIMES_DIR).toBe(join('profile', 'engine', 'bundled-runtimes'))
    }
  )

  it('uses the final named profile for packaged Playwright launches', () => {
    vi.stubEnv('PLAYWRIGHT_TEST', '1')
    configureLaunchInstance(['--aether-instance=qa'])
    expect(process.env.AETHER_BUNDLED_RUNTIMES_DIR).toBe(
      join('profile', 'instances', 'qa', 'engine', 'bundled-runtimes')
    )
  })

  it('preserves an explicit cache directory', () => {
    vi.stubEnv('AETHER_BUNDLED_RUNTIMES_DIR', 'custom')
    configureLaunchInstance(['--user-data-dir=profile'])
    expect(process.env.AETHER_BUNDLED_RUNTIMES_DIR).toBe('custom')
  })

  it('keeps the normal packaged cache unchanged', () => {
    configureLaunchInstance([])
    expect(process.env.AETHER_BUNDLED_RUNTIMES_DIR).toBeUndefined()
  })

  it('keeps unpackaged launches unchanged even under Playwright', () => {
    app.isPackaged = false
    vi.stubEnv('PLAYWRIGHT_TEST', '1')
    configureLaunchInstance(['--user-data-dir=profile'])
    expect(process.env.AETHER_BUNDLED_RUNTIMES_DIR).toBeUndefined()
  })
})
