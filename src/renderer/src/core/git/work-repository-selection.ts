import { getEngineStorageKey, sessionStorageKey } from '../engine/source'
import { gitFilePath } from './git-target'

const LEGACY_REPOSITORY_PREFIX = 'aether:workGitRepository:'
const REPOSITORY_KEY_PREFIX = 'aether:workGitRepoSelection:'
const LEGACY_DRAFT_PREFIX = 'aether:workGitDraft:'
const DRAFT_KEY_PREFIX = 'aether:workGitRepoDraft:'

const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function isAbsoluteWorkspacePath(cwd: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(cwd.trim())
}

export function normalizeGitWorkspaceKey(cwd: string): string {
  const trimmed = cwd.trim().replace(/\\/g, '/')
  if (!trimmed) return ''
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(trimmed)
  let normalized = trimmed.replace(/\/+$/, '')
  if (windows && /^[A-Za-z]:$/.test(normalized)) normalized += '/'
  else if (!normalized && trimmed.startsWith('/')) normalized = '/'
  return windows ? normalized.toLowerCase() : normalized
}

function normalizeRepositoryPart(cwd: string, repositoryPath: string): string {
  const normalized = repositoryPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return ''
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd.trim())
  return windows ? normalized.toLowerCase() : normalized
}

export function isSharedGitWorkspace(cwd: string): boolean {
  return Boolean(normalizeGitWorkspaceKey(cwd)) && isAbsoluteWorkspacePath(cwd)
}

export function gitRepositoryKey(cwd: string, repositoryPath = '', sessionId = ''): string {
  if (isSharedGitWorkspace(cwd)) {
    return `repo:${JSON.stringify([normalizeGitWorkspaceKey(cwd), normalizeRepositoryPart(cwd, repositoryPath)])}`
  }
  return `session:${JSON.stringify([sessionId, cwd, repositoryPath])}`
}

export function workGitDraftKey(cwd: string, repositoryPath = '', sessionId = ''): string {
  if (isSharedGitWorkspace(cwd)) {
    return sessionStorageKey(
      `${DRAFT_KEY_PREFIX}${encodeURIComponent(gitRepositoryKey(cwd, repositoryPath))}`
    )
  }
  return sessionStorageKey(
    `${LEGACY_DRAFT_PREFIX}${encodeURIComponent(sessionId)}:${encodeURIComponent(cwd)}:${encodeURIComponent(repositoryPath)}`
  )
}

function parseLegacyParts(key: string, prefix: string, expectedCount: number): string[] | null {
  if (!key.startsWith(prefix)) return null
  const suffix = key.slice(prefix.length)
  const source = getEngineStorageKey()
  const parts = suffix.split(':')
  if (source) {
    if (parts.length !== expectedCount + 1) return null
    if (parts[expectedCount] !== encodeURIComponent(source)) return null
  } else if (parts.length !== expectedCount) {
    return null
  }
  try {
    return parts.slice(0, expectedCount).map((part) => decodeURIComponent(part))
  } catch {
    return null
  }
}

export function matchesLegacyWorkGitDraftKey(
  slotKey: string,
  cwd: string,
  repositoryPath = ''
): boolean {
  if (!isSharedGitWorkspace(cwd)) return false
  const parts = parseLegacyParts(slotKey, LEGACY_DRAFT_PREFIX, 3)
  if (!parts) return false
  const [, rawCwd, rawRepo] = parts
  return (
    normalizeGitWorkspaceKey(rawCwd) === normalizeGitWorkspaceKey(cwd) &&
    normalizeRepositoryPart(cwd, rawRepo) === normalizeRepositoryPart(cwd, repositoryPath)
  )
}

function legacyWorkGitRepositoryKey(sessionId: string, cwd: string): string {
  return sessionStorageKey(
    `${LEGACY_REPOSITORY_PREFIX}${encodeURIComponent(sessionId)}:${encodeURIComponent(cwd)}`
  )
}

function matchesLegacyWorkGitRepositoryKey(key: string, cwd: string): boolean {
  const parts = parseLegacyParts(key, LEGACY_REPOSITORY_PREFIX, 2)
  if (!parts) return false
  const [, rawCwd] = parts
  return normalizeGitWorkspaceKey(rawCwd) === normalizeGitWorkspaceKey(cwd)
}

export function workGitRepositoryKey(sessionId: string, cwd: string): string {
  if (isSharedGitWorkspace(cwd)) {
    return sessionStorageKey(
      `${REPOSITORY_KEY_PREFIX}${encodeURIComponent(normalizeGitWorkspaceKey(cwd))}`
    )
  }
  return legacyWorkGitRepositoryKey(sessionId, cwd)
}

function safeRepositoryPath(raw: string | null): string | null {
  if (!raw) return null
  try {
    return gitFilePath(raw)
  } catch {
    return null
  }
}

export function getWorkGitRepository(sessionId: string, cwd: string): string {
  const shared = isSharedGitWorkspace(cwd)
  if (!shared && !sessionId) return ''
  try {
    const direct = safeRepositoryPath(localStorage.getItem(workGitRepositoryKey(sessionId, cwd)))
    if (direct) return direct
    if (!shared) return ''
    if (sessionId) {
      const legacy = safeRepositoryPath(localStorage.getItem(legacyWorkGitRepositoryKey(sessionId, cwd)))
      if (legacy) return legacy
    }
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (!key || !matchesLegacyWorkGitRepositoryKey(key, cwd)) continue
      const legacy = safeRepositoryPath(localStorage.getItem(key))
      if (legacy) return legacy
    }
    return ''
  } catch {
    return ''
  }
}

export function setWorkGitRepository(sessionId: string, cwd: string, path: string): string {
  const normalized = path ? gitFilePath(path) : ''
  const shared = isSharedGitWorkspace(cwd)
  if (!shared && !sessionId) return normalized
  try {
    const key = workGitRepositoryKey(sessionId, cwd)
    if (normalized) localStorage.setItem(key, normalized)
    else localStorage.removeItem(key)
    if (shared) {
      const staleKeys: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const existing = localStorage.key(i)
        if (existing && existing !== key && matchesLegacyWorkGitRepositoryKey(existing, cwd)) {
          staleKeys.push(existing)
        }
      }
      for (const staleKey of staleKeys) localStorage.removeItem(staleKey)
    }
  } catch {
    // Ignore storage failures in restricted contexts.
  }
  emit()
  return normalized
}

export function subscribeWorkGitRepository(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
