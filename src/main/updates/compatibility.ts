// Version of the desktop persistence contract, not the application version.
// Bump when a previous desktop can no longer consume the new writes.
export const desktopFormat = 1
export interface DataCompatibility {
  desktop: number
  full: number
  coordinationOnly: number
  migration: 'none' | 'backward-compatible'
  rollbackSupported: true
}

// The signed release pair must have a reviewed common read/write format.
// Reversible migrations still need a tested restoration path before we can admit them.
export function parseCompatibility(value: unknown): DataCompatibility | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { desktop, full, coordinationOnly, migration, rollbackSupported } =
    value as Partial<DataCompatibility>
  if (
    desktop !== desktopFormat ||
    typeof full !== 'number' ||
    typeof coordinationOnly !== 'number' ||
    !Number.isSafeInteger(full) ||
    full <= 0 ||
    !Number.isSafeInteger(coordinationOnly) ||
    coordinationOnly <= 0 ||
    (migration !== 'none' && migration !== 'backward-compatible') ||
    rollbackSupported !== true
  )
    return undefined
  return Object.freeze({ desktop, full, coordinationOnly, migration, rollbackSupported })
}

export function supportsRuntime(
  contract: DataCompatibility,
  profile: unknown,
  schema: unknown
): boolean {
  if (!parseCompatibility(contract)) return false
  if (profile === 'full') return schema === contract.full
  return profile === 'coordination-only' && schema === contract.coordinationOnly
}
