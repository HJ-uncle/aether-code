import { app, crashReporter } from 'electron'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

type DiagnosticDetails = Record<string, string | number | boolean | undefined>
type DiagnosticWriter = (event: string, details?: DiagnosticDetails) => void

// Keep a no-op writer until startup diagnostics are initialized. Engine health
// probes can run after app readiness and must never make logging a dependency
// for the main process to stay alive.
let diagnosticWriter: DiagnosticWriter = () => undefined

/**
 * Append a bounded, local diagnostic event to the native process journal.
 * Callers should pass only operational metadata; credentials and request bodies
 * must never be written here.
 */
export function recordNativeDiagnostic(event: string, details: DiagnosticDetails = {}): void {
  diagnosticWriter(event, details)
}

/** Native failures never reach React's error handler; retain local evidence across restarts. */
export function initializeNativeDiagnostics(): void {
  const directory = join(app.getPath('userData'), 'logs')
  const journal = join(directory, 'native-processes.jsonl')
  const pendingLines: string[] = []
  let draining = false

  const writeLinesSync = (lines: string[]): void => {
    if (!lines.length) return
    try {
      mkdirSync(directory, { recursive: true })
      if (existsSync(journal) && statSync(journal).size > 512 * 1024) {
        rmSync(journal + '.previous', { force: true })
        renameSync(journal, journal + '.previous')
      }
      appendFileSync(journal, lines.join(''))
    } catch {
      // A read-only/full profile must not turn diagnostics into another crash.
    }
  }

  const flushSync = (): void => {
    if (!pendingLines.length) return
    const batch = pendingLines.splice(0, pendingLines.length)
    writeLinesSync(batch)
  }

  const drainAsync = (): void => {
    if (draining || !pendingLines.length) return
    draining = true
    const batch = pendingLines.splice(0, pendingLines.length)
    void (async () => {
      try {
        await mkdir(directory, { recursive: true })
        try {
          const info = await stat(journal)
          if (info.size > 512 * 1024) {
            await rm(journal + '.previous', { force: true }).catch(() => undefined)
            await rename(journal, journal + '.previous')
          }
        } catch {
          // Journal does not exist yet.
        }
        await appendFile(journal, batch.join(''))
      } catch {
        // Best-effort diagnostics must never surface unhandled rejections.
      } finally {
        draining = false
        if (pendingLines.length) drainAsync()
      }
    })()
  }

  const formatEntry = (event: string, details: DiagnosticDetails = {}): string =>
    JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...details }) + '\n'

  const recordSync = (event: string, details: DiagnosticDetails = {}): void => {
    pendingLines.push(formatEntry(event, details))
    flushSync()
  }

  const record = (event: string, details: DiagnosticDetails = {}): void => {
    pendingLines.push(formatEntry(event, details))
    if (pendingLines.length > 256) {
      pendingLines.splice(0, pendingLines.length - 256)
    }
    drainAsync()
  }

  diagnosticWriter = record
  const version = app.getVersion()
  recordSync('startup', { version, ppid: process.ppid, electron: process.versions.electron, platform: process.platform, arch: process.arch })

  // The profile lock is already held. A leftover marker only means we couldn't
  // confirm exit (including failed disk cleanup), not that the process crashed.
  const marker = join(directory, 'native-run.json')
  const current = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), version })
  const readMarker = (): string | undefined => {
    try {
      if (statSync(marker).size <= 1024) return readFileSync(marker, 'utf8')
    } catch { /* First run or inaccessible profile. */ }
    return undefined
  }
  try {
    const raw = readMarker()
    if (raw) {
      const previous = JSON.parse(raw)
      if (Number.isInteger(previous?.pid) && previous.pid > 0 && typeof previous.startedAt === 'string' && typeof previous.version === 'string') {
        record('previous-exit-unconfirmed', {
          previousPid: previous.pid, previousStartedAt: previous.startedAt, previousVersion: previous.version
        })
      }
    }
  } catch { /* Ignore incomplete markers. */ }
  try {
    writeFileSync(marker, current)
  } catch { /* Journaling can still work without a marker. */ }
  const confirmExit = (): void => {
    try {
      if (readMarker() === current) rmSync(marker)
    } catch { /* Cleanup is best effort. */ }
  }
  try {
    // Dumps remain on this computer. No endpoint is configured and no upload is permitted.
    crashReporter.start({ uploadToServer: false, compress: true })
    record('crash-reporter-ready')
  } catch {
    record('crash-reporter-unavailable')
  }
  app.on('child-process-gone', (_event, details) => {
    record('child-process-gone', { type: details.type, reason: details.reason, exitCode: details.exitCode })
  })
  app.on('web-contents-created', (_event, contents) => {
    const webContentsId = contents.id
    contents.on('render-process-gone', (_event, details) => {
      record('render-process-gone', { webContentsId, reason: details.reason, exitCode: details.exitCode })
    })
  })
  app.on('before-quit', () => recordSync('before-quit'))
  app.on('will-quit', () => recordSync('will-quit'))
  app.on('quit', (_event, exitCode) => {
    recordSync('quit', { exitCode })
    confirmExit()
  })
  process.on('exit', exitCode => {
    recordSync('process-exit', { exitCode })
    confirmExit()
  })
}
