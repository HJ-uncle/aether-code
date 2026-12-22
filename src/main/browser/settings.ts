import { app } from 'electron'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_BROWSER_SETTINGS, type BrowserSettings } from '../../shared/browser'
import { sanitizeStoredBrowserSettings, validateSettings } from './validation'

/** A separate file avoids turning browser cookies/settings into engine configuration. */
export class BrowserSettingsStore {
  private cache: BrowserSettings | undefined

  constructor(private readonly baseDir?: string) {}

  get(): BrowserSettings {
    if (!this.cache) {
      try {
        const parsed = JSON.parse(readFileSync(this.path(), 'utf8')) as unknown
        this.cache = sanitizeStoredBrowserSettings(DEFAULT_BROWSER_SETTINGS, parsed)
      } catch {
        this.cache = { ...DEFAULT_BROWSER_SETTINGS }
      }
    }
    return structuredClone(this.cache)
  }

  update(patch: Partial<BrowserSettings>): BrowserSettings {
    const next = validateSettings(this.get(), patch)
    const file = this.path()
    const temporary = `${file}.${process.pid}.tmp`
    mkdirSync(this.dir(), { recursive: true })
    try {
      writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8')
      renameSync(temporary, file)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch { /* preserve the storage error */ }
      throw error
    }
    this.cache = next
    return this.get()
  }

  private dir(): string { return this.baseDir ?? app.getPath('userData') }
  private path(): string { return join(this.dir(), 'browser-settings.json') }
}
