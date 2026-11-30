import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Seed writable skills without replacing user edits; a packaged runtime remains read-only. */
function copyMissing(source: string, target: string): void {
  if (lstatSync(source).isSymbolicLink()) throw new Error('Bundled skills must not contain symbolic links')
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error('Writable skills must not contain symbolic links')
  if (lstatSync(source).isDirectory()) {
    mkdirSync(target, { recursive: true })
    for (const child of readdirSync(source)) copyMissing(join(source, child), join(target, child))
  } else if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true })
    try { copyFileSync(source, target, constants.COPYFILE_EXCL) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
}

export function preparePackagedRuntime(root: string, userData: string, workspaceOverride?: string): { cwd: string; env: Record<string, string> } {
  const state = join(userData, 'engine', 'state')
  const skills = join(userData, 'engine', 'skills')
  // Keep the desktop launcher on the same launch contract as the terminal
  // client.  The engine's user-facing configuration belongs in ~/.aether;
  // userData remains only for installation-owned runtime state and bundled
  // assets.  Explicit operator settings still win when supplied by the host.
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() || join(homedir(), '.aether')
  const seed = join(root, 'SKILLs')
  if (!existsSync(seed)) throw new Error('安装包缺少内置技能资源，请重新安装配套版本')
  mkdirSync(state, { recursive: true })
  copyMissing(seed, skills)
  return { cwd: state, env: {
    NODE_ENV: 'production',
    WORKSPACE_ROOT: workspaceOverride?.trim() ? workspaceOverride : join(state, 'workspace'),
    QA_LOG_DIR: join(state, 'logs', 'qa'),
    AETHER_GLOBAL_DIR: globalDir,
    AETHER_ASSOCIATED_DB: join(globalDir, 'state', 'associations.db'),
    AETHER_ROLLBACK_JOURNAL_FILE: join(globalDir, 'state', 'rollback-journal.json'),
    SKILLS_ROOT: skills,
  } }
}
