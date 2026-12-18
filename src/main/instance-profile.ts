import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import { parseLaunchInstance } from '../shared/instance-profile'

/**
 * A normal packaged launch keeps the historical profile and single-instance behavior.
 * Unpackaged launches (dev/preview/scripts) default to the isolated `dev` profile
 * unless `--user-data-dir`, `--new-instance`, or `--aether-instance=<id>` is passed,
 * so development runs never share userData or engine workspace locks with the
 * installed packaged app.
 */
export interface LaunchInstanceProfile {
  readonly mode: 'default' | 'named' | 'new'
  readonly id: string | null
  readonly userDataPath: string
}

/** Configure a profile before any module starts reading settings or engine state. */
export function configureLaunchInstance(
  argv: readonly string[] = process.argv
): LaunchInstanceProfile {
  const requested = parseLaunchInstance(
    argv,
    `instance-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`,
    { isPackaged: app.isPackaged }
  )
  const base = app.getPath('userData')
  const userDataPath = requested.id ? join(base, 'instances', requested.id) : base
  if (requested.id) {
    // Isolating the Chromium profile also isolates settings, credentials and
    // engine SQLite state. Port leases intentionally live in a shared temp
    // directory so separate profiles can coordinate automatic port selection.
    app.setPath('userData', userDataPath)
    process.env.AETHER_DESKTOP_INSTANCE_ID = requested.id
  }
  if (
    app.isPackaged &&
    !process.env.AETHER_BUNDLED_RUNTIMES_DIR?.trim() &&
    (process.env.PLAYWRIGHT_TEST ||
      argv.some((arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir=')))
  ) {
    process.env.AETHER_BUNDLED_RUNTIMES_DIR = join(userDataPath, 'engine', 'bundled-runtimes')
  }
  return { ...requested, userDataPath }
}
