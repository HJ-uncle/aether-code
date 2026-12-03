import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Fresh build snapshots may be replaced; user work belongs to the desktop profile. */
export function developmentRuntimeEnvironment(entryPath: string, userData: string): { cwd: string; env: Record<string, string> } {
  const cwd = dirname(entryPath)
  return { cwd, env: {
    WORKSPACE_ROOT: join(userData, 'engine', 'state', 'workspace'),
    AETHER_GLOBAL_DIR: process.env.AETHER_GLOBAL_DIR?.trim() || join(homedir(), '.aether'),
  } }
}
