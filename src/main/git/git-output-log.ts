import path from 'node:path'
import type { GitOutputEntry } from '../../shared/git-types'

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function matchesCwd(entryCwd: string, targetCwd: string): boolean {
  const a = normalizeCwd(entryCwd)
  const b = normalizeCwd(targetCwd)
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

const MAX_ENTRIES = 300
const MAX_STDERR_LENGTH = 2000

let nextId = 1
const entries: GitOutputEntry[] = []

function sanitizeSecrets(text: string): string {
  return text.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
}

function formatCommand(args: readonly string[]): string {
  return sanitizeSecrets(`git ${args.join(' ')}`).slice(0, 400)
}

function formatStderr(stderr: string | undefined): string | undefined {
  if (!stderr) return undefined
  const trimmed = sanitizeSecrets(stderr.trim())
  if (!trimmed) return undefined
  return trimmed.length > MAX_STDERR_LENGTH
    ? `${trimmed.slice(0, MAX_STDERR_LENGTH)}…`
    : trimmed
}

export function recordGitOutput(input: {
  cwd: string
  args: readonly string[]
  durationMs: number
  ok: boolean
  stderr?: string
}): GitOutputEntry {
  const entry: GitOutputEntry = {
    id: nextId++,
    timestamp: Date.now(),
    cwd: input.cwd,
    command: formatCommand(input.args),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    ok: input.ok,
    ...(formatStderr(input.stderr) ? { stderr: formatStderr(input.stderr) } : {})
  }
  entries.push(entry)
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES)
  }
  return entry
}

export function listGitOutput(cwd?: string): GitOutputEntry[] {
  if (!cwd) return [...entries]
  return entries.filter((item) => matchesCwd(item.cwd, cwd))
}

export function clearGitOutput(cwd?: string): void {
  if (!cwd) {
    entries.length = 0
    return
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (matchesCwd(entries[i].cwd, cwd)) {
      entries.splice(i, 1)
    }
  }
}
