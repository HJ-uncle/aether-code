import { sessionStorageKey } from '../engine/source'
import { gitFilePath } from './git-target'

const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function workGitRepositoryKey(sessionId: string, cwd: string): string {
  return sessionStorageKey(
    `aether:workGitRepository:${encodeURIComponent(sessionId)}:${encodeURIComponent(cwd)}`
  )
}

export function getWorkGitRepository(sessionId: string, cwd: string): string {
  if (!sessionId) return ''
  try {
    const raw = localStorage.getItem(workGitRepositoryKey(sessionId, cwd))
    return raw ? gitFilePath(raw) : ''
  } catch {
    return ''
  }
}

export function setWorkGitRepository(sessionId: string, cwd: string, path: string): string {
  const normalized = path ? gitFilePath(path) : ''
  if (!sessionId) return normalized
  try {
    const key = workGitRepositoryKey(sessionId, cwd)
    if (normalized) localStorage.setItem(key, normalized)
    else localStorage.removeItem(key)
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
