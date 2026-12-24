import { OPEN_WITH_APP_IDS, type OpenWithApp, type OpenWithAppId } from '@shared/ipc'

const LAST_OPEN_WITH_STORAGE_KEY = 'aether.openWith.lastApp.v1'
const validAppIds = new Set<string>(OPEN_WITH_APP_IDS)

export function getLastOpenWithApp(): OpenWithAppId | null {
  try {
    const raw = window.localStorage.getItem(LAST_OPEN_WITH_STORAGE_KEY)
    return raw && validAppIds.has(raw) ? (raw as OpenWithAppId) : null
  } catch {
    return null
  }
}

export function recordLastOpenWithApp(id: OpenWithAppId): void {
  if (!validAppIds.has(id)) return
  try {
    window.localStorage.setItem(LAST_OPEN_WITH_STORAGE_KEY, id)
  } catch {
    /* Storage quota or private mode failures are non-fatal. */
  }
}

/**
 * Promote the most recently used available app to the top while preserving the
 * natural editor -> terminal ordering for the rest.
 */
export function sortOpenWithApps(
  apps: readonly OpenWithApp[],
  preferredId: OpenWithAppId | null = getLastOpenWithApp()
): { apps: OpenWithApp[]; lastUsedId: OpenWithAppId | null } {
  if (!preferredId) return { apps: [...apps], lastUsedId: null }
  const index = apps.findIndex((app) => app.id === preferredId && app.available)
  if (index < 0) return { apps: [...apps], lastUsedId: null }
  if (index === 0) return { apps: [...apps], lastUsedId: preferredId }
  const next = [...apps]
  const [preferred] = next.splice(index, 1)
  next.unshift(preferred)
  return { apps: next, lastUsedId: preferredId }
}
