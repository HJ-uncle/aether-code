/**
 * Shared Git failure classification for the main and renderer processes.
 *
 * A missing workspace and a missing Git executable are different recovery
 * actions. Keep this classifier independent of Electron/React so every Git
 * entry point presents the same user-facing state.
 */
export type GitEnvironmentErrorCode = 'workspace-unavailable' | 'git-not-installed'

const WORKSPACE_ERROR = '工作区目录不可用：目录不存在或已被移除。'
const GIT_NOT_INSTALLED_ERROR = '未找到 git 命令：请安装 Git 并加入 PATH 后重试。'

/** Match internal repository lock contention failures so they are never misclassified as a missing workspace. */
function isRepositoryLeaseFailure(message: string): boolean {
  return /Git repository is busy|仓库正在执行|仓库正被其他 Git 操作占用|Resource is busy:/i.test(message)
}

/** Match filesystem lookup failures without treating every ENOENT as Git missing. */
function isWorkspaceLookupFailure(message: string): boolean {
  if (/当前工作区目录不可用|工作区目录不存在|Bound workspace is no longer available|workspaceRoot must be an existing directory/i.test(message)) {
    return true
  }
  if (isRepositoryLeaseFailure(message)) return false
  const missing = '(?:ENOENT|ENOTDIR|no such file or directory)'
  const lookup = '(?:lstat|stat|realpath|readdir|directory|workspace)'
  return new RegExp(`${missing}[^\\n]*${lookup}|${lookup}[^\\n]*${missing}`, 'i').test(message)
}

/** Match process-launch failures for the Git executable itself. */
function isGitExecutableFailure(message: string): boolean {
  return /未找到 git 命令|git(?:\.exe)?\s+command\s+not\s+found|(?:spawn|exec(?:file)?)[^\n]*git(?:\.exe)?[^\n]*(?:ENOENT|not found)|(?:ENOENT|not found)[^\n]*(?:spawn|exec(?:file)?)[^\n]*git(?:\.exe)?/i.test(message)
}

/** Return the typed environment failure represented by a raw Git error. */
export function classifyGitError(
  errorCode: string | undefined,
  message: string
): GitEnvironmentErrorCode | undefined {
  if (errorCode === 'workspace-unavailable' || errorCode === 'git-not-installed') return errorCode
  // Preserve explicit non-environment error codes such as git-busy.
  if (errorCode) return undefined
  // Process launch errors have a more specific meaning than a bare ENOENT.
  if (isGitExecutableFailure(message)) return 'git-not-installed'
  if (isWorkspaceLookupFailure(message)) return 'workspace-unavailable'
  return undefined
}

/** Stable Chinese copy used after the raw path-bearing error is classified. */
export function gitErrorMessage(errorCode: GitEnvironmentErrorCode): string {
  return errorCode === 'workspace-unavailable' ? WORKSPACE_ERROR : GIT_NOT_INSTALLED_ERROR
}
