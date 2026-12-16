/**
 * Pure dismissal state helper for store-owned or derived notices.
 *
 * Keeps dismissal scoped to a specific (scope, value) pair so closing one
 * error hides only that occurrence: once the value clears, changes, or the
 * scope switches, any subsequent notice reappears automatically.
 */
export interface DismissedNoticeEntry<T> {
  scope: string | number | null
  value: T
}

export function isNoticeDismissed<T>(
  dismissed: DismissedNoticeEntry<T> | null,
  value: T | null | undefined,
  scope: string | number | null = null
): boolean {
  if (value === null || value === undefined || value === '') return false
  if (!dismissed) return false
  return dismissed.scope === scope && Object.is(dismissed.value, value)
}

export function reconcileDismissedNotice<T>(
  dismissed: DismissedNoticeEntry<T> | null,
  value: T | null | undefined,
  scope: string | number | null = null
): DismissedNoticeEntry<T> | null {
  if (!dismissed) return null
  if (value === null || value === undefined || value === '') return null
  if (dismissed.scope !== scope || !Object.is(dismissed.value, value)) return null
  return dismissed
}
