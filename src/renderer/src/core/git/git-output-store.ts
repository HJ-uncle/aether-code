import type { GitOutputEntry } from '@shared/git-types'

const MAX_ENTRIES = 300
let nextId = 1_000_000
const entries: GitOutputEntry[] = []

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function matchesCwd(entryCwd: string, targetCwd: string): boolean {
  if (!entryCwd || entryCwd === '.' || !targetCwd || targetCwd === '.') return true
  const a = normalizePath(entryCwd)
  const b = normalizePath(targetCwd)
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

export function recordRendererGitOutput(input: {
  cwd: string
  command: string
  durationMs: number
  ok: boolean
  stderr?: string
}): void {
  entries.push({
    id: nextId++,
    timestamp: Date.now(),
    cwd: input.cwd,
    command: input.command,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    ok: input.ok,
    ...(input.stderr?.trim() ? { stderr: input.stderr.trim().slice(0, 2000) } : {})
  })
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES)
  }
}

export function listRendererGitOutput(cwd?: string): GitOutputEntry[] {
  if (!cwd) return [...entries]
  return entries.filter((item) => matchesCwd(item.cwd, cwd))
}

export function clearRendererGitOutput(cwd?: string): void {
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
