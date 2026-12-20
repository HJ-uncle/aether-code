import { constants, existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Seed writable skills without replacing user edits; a packaged runtime remains read-only. */
async function copyMissing(source: string, target: string): Promise<void> {
  const sourceStat = await lstat(source)
  if (sourceStat.isSymbolicLink()) throw new Error('Bundled skills must not contain symbolic links')
  const targetStat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (targetStat?.isSymbolicLink()) throw new Error('Writable skills must not contain symbolic links')
  if (sourceStat.isDirectory()) {
    await mkdir(target, { recursive: true })
    for (const child of await readdir(source)) await copyMissing(join(source, child), join(target, child))
  } else if (!targetStat) {
    await mkdir(dirname(target), { recursive: true })
    try { await copyFile(source, target, constants.COPYFILE_EXCL) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
}

export async function preparePackagedRuntime(root: string, userData: string): Promise<{ cwd: string; env: Record<string, string> }> {
  const state = join(userData, 'engine', 'state')
  const skills = join(userData, 'engine', 'skills')
  // Keep the desktop launcher on the same launch contract as the terminal
  // client.  The engine's user-facing configuration belongs in ~/.aether;
  // userData remains only for installation-owned runtime state and bundled
  // assets.  Explicit operator settings still win when supplied by the host.
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() || join(homedir(), '.aether')
  const seed = join(root, 'SKILLs')
  if (!existsSync(seed)) throw new Error('安装包缺少内置技能资源，请重新安装配套版本')
  await mkdir(state, { recursive: true })
  await copyMissing(seed, skills)
  return { cwd: state, env: {
    NODE_ENV: 'production',
    WORKSPACE_ROOT: join(state, 'workspace'),
    QA_LOG_DIR: join(state, 'logs', 'qa'),
    AETHER_GLOBAL_DIR: globalDir,
    AETHER_ASSOCIATED_DB: join(globalDir, 'state', 'associations.db'),
    AETHER_ROLLBACK_JOURNAL_FILE: join(globalDir, 'state', 'rollback-journal.json'),
    SKILLS_ROOT: skills,
  } }
}
