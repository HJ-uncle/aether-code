/**
 * 全局搜索（主进程入口与安全控制面）
 *
 * 三级策略由无 Electron 依赖的 `workspace-search-runner.ts` 执行（供 utilityProcess
 * 与主进程降级路径共享同一套语义）：
 *   1. ripgrep (`rg --json`)
 *   2. git 仓库根目录内 `git grep`
 *   3. 兜底 Node 遍历
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  FilesExclude,
  ReplaceOutcome,
  ReplacePreviewOutcome,
  SearchOptions,
  SearchOutcome
} from '@shared/ipc'
import { assertAllowed } from '../fs/file-service'
import { gitProcessEnvironment, resolveGitExecutable } from '../git/git-resolver'
import { resolveRipgrepExecutable, resolveRipgrepExecutableAsync, rgProcessEnvironment } from './rg-resolver'
import type { SerializedSearchTools } from '../utility/protocol'
import {
  buildSearchRegExp,
  EMPTY_SEARCH_OPTIONS,
  escapeReplacement,
  runReplacePreview,
  runWorkspaceSearch,
  type SearchToolResolver
} from '../utility/workspace-search-runner'

const MAX_FILE_BYTES = 512 * 1024

function toSerializedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

function createMainProcessToolResolver(): SearchToolResolver {
  return {
    resolveRg: () => {
      const rg = resolveRipgrepExecutable()
      if (!rg) return null
      return {
        path: rg.path,
        supportsPcre2: rg.supportsPcre2,
        env: rgProcessEnvironment()
      }
    },
    resolveGit: () => ({
      path: resolveGitExecutable(),
      env: gitProcessEnvironment()
    }),
    assertFilePath: assertAllowed
  }
}

/**
 * 在主进程安全预解析 `rg` 与 `git` 绝对路径及运行环境，供 `utilityProcess`
 * 离主进程执行搜索与替换预览时使用（无需在 utilityProcess 内依赖 Electron `app`）。
 */
export function resolveSearchToolsForUtility(): SerializedSearchTools {
  let rg: SerializedSearchTools['rg'] = null
  try {
    const resolved = resolveRipgrepExecutable()
    if (resolved) {
      rg = {
        path: resolved.path,
        supportsPcre2: resolved.supportsPcre2,
        env: toSerializedEnv(rgProcessEnvironment())
      }
    }
  } catch {
    rg = null
  }

  let git: SerializedSearchTools['git'] = null
  try {
    git = {
      path: resolveGitExecutable(),
      env: toSerializedEnv(gitProcessEnvironment())
    }
  } catch {
    git = null
  }

  return { rg, git }
}

/** 异步预解析搜索工具，避免首次触发全局搜索时主进程同步探测 `rg --pcre2-version`。 */
export async function resolveSearchToolsForUtilityAsync(): Promise<SerializedSearchTools> {
  let rg: SerializedSearchTools['rg'] = null
  try {
    const resolved = await resolveRipgrepExecutableAsync()
    if (resolved) {
      rg = {
        path: resolved.path,
        supportsPcre2: resolved.supportsPcre2,
        env: toSerializedEnv(rgProcessEnvironment())
      }
    }
  } catch {
    rg = null
  }

  let git: SerializedSearchTools['git'] = null
  try {
    git = {
      path: resolveGitExecutable(),
      env: toSerializedEnv(gitProcessEnvironment())
    }
  } catch {
    git = null
  }

  return { rg, git }
}

/**
 * 工作区全文搜索（主进程本地执行 / utility 不可用时的透明降级实现）。
 */
export function searchWorkspace(
  root: string,
  query: string,
  options: SearchOptions = EMPTY_SEARCH_OPTIONS,
  excludes: FilesExclude = {}
): Promise<SearchOutcome> {
  const safeRoot = assertAllowed(root)
  return runWorkspaceSearch(safeRoot, query, options, excludes, createMainProcessToolResolver())
}

/**
 * 按搜索条件对命中文件做「文件内全部替换」并写盘。
 */
export async function replaceWorkspace(
  root: string,
  query: string,
  options: SearchOptions,
  replaceText: string,
  excludes: FilesExclude = {}
): Promise<ReplaceOutcome> {
  const safeRoot = assertAllowed(root)
  const trimmed = query.trim()
  if (!trimmed) return { files: [], replacements: 0 }

  const regex = buildSearchRegExp(trimmed, options, true)
  if (!regex) return { files: [], replacements: 0, error: '正则表达式无效' }

  const outcome = await searchWorkspace(safeRoot, trimmed, options, excludes)
  if (outcome.error) return { files: [], replacements: 0, error: outcome.error }

  const replacement = options.useRegex ? replaceText : escapeReplacement(replaceText)
  const files: string[] = []
  let replacements = 0

  for (const rel of new Set(outcome.hits.map((hit) => hit.path))) {
    const abs = assertAllowed(join(safeRoot, rel))
    let content: string
    try {
      const buffer = await readFile(abs)
      if (buffer.length > MAX_FILE_BYTES || buffer.includes(0)) continue
      content = buffer.toString('utf8')
    } catch {
      continue
    }

    const count = content.match(regex)?.length ?? 0
    if (count === 0) continue

    const updated = content.replace(regex, replacement)
    if (updated === content) continue

    try {
      await writeFile(abs, updated, 'utf8')
    } catch {
      continue
    }
    files.push(rel)
    replacements += count
  }

  return { files, replacements }
}

/**
 * 生成替换预览（主进程本地执行 / utility 不可用时的透明降级实现）。
 */
export function previewReplaceWorkspace(
  root: string,
  query: string,
  options: SearchOptions,
  replaceText: string,
  excludes: FilesExclude = {}
): Promise<ReplacePreviewOutcome> {
  const safeRoot = assertAllowed(root)
  return runReplacePreview(
    safeRoot,
    query,
    options,
    replaceText,
    excludes,
    createMainProcessToolResolver()
  )
}
