import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Fresh build snapshots may be replaced; isolate dev state from packaged ~/.aether by default. */
export function developmentRuntimeEnvironment(entryPath: string, userData: string): { cwd: string; env: Record<string, string> } {
  const cwd = dirname(entryPath)
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() || join(homedir(), '.aether-dev')
  const stateDir = join(globalDir, 'state')
  return { cwd, env: {
    WORKSPACE_ROOT: join(userData, 'engine', 'state', 'workspace'),
    AETHER_GLOBAL_DIR: globalDir,
    AETHER_ASSOCIATED_DB: process.env.AETHER_ASSOCIATED_DB?.trim() || join(stateDir, 'associations.db'),
    AETHER_HISTORY_DATA_DIR: process.env.AETHER_HISTORY_DATA_DIR?.trim() || join(stateDir, 'history.jsonl'),
    AETHER_ROLLBACK_JOURNAL_FILE: process.env.AETHER_ROLLBACK_JOURNAL_FILE?.trim() || join(stateDir, 'rollback-journal.json'),
  } }
}
