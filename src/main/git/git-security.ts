/**
 * Git 子进程安全参数硬化。
 *
 * 防护目标（参考 Git 安全最佳实践与恶意仓库 RCE 攻击面）：
 * 1. 所有 Git 调用强制前置 `-c safe.bareRepository=explicit`，防止在不可信工作区内
 *    嵌入伪造 bare `.git` 目录时被 Git 自动发现并加载恶意配置。
 * 2. 所有非用户显式写钩子的命令（状态查询、diff、log、blame、rev-parse、worktree、
 *    clone、git grep 等后台/只读/探测操作）强制禁用本地 hooks（`core.hooksPath=NUL|/dev/null`）
 *    并关闭 `core.fsmonitor=false`，避免仅打开不可信仓库或拉取预览就触发任意命令执行。
 * 3. 用户显式发起且依赖本地开发钩子（如 husky / pre-commit / commit-msg）的写操作保留
 *    原有 hooks 行为，确保日常研发工作流零破坏。
 */

export interface HardenGitArgsOptions {
  /** 是否允许运行仓库本地 hooks；省略时根据 Git 子命令自动判定。 */
  allowHooks?: boolean
  /** 默认注入 `-c core.quotePath=false` 以保留中文路径原始输出；传入 false 可关闭。 */
  quotePathFalse?: boolean
  /** 仅用于跨平台单测覆盖 `process.platform`。 */
  platform?: NodeJS.Platform
}

/** 用户显式触发、且在正常开发流中合法使用本地 Git hooks 的写子命令。 */
const GIT_USER_HOOK_SUBCOMMANDS = new Set([
  'commit',
  'push',
  'merge',
  'rebase',
  'cherry-pick',
  'checkout',
  'switch',
  'pull',
  'am'
])

/** 会消费紧邻下一个参数的 Git 顶层选项（用于准确识别真正的子命令名）。 */
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path'
])

export function nullGitHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null'
}

/** 提取 Git 参数数组中的首个真实子命令（跳过顶层 `-c` / `-C` 等全局选项）。 */
export function resolveGitSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!token) continue
    if (token === '--') return undefined
    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      i += 1
      continue
    }
    if (token.startsWith('-')) continue
    return token.toLowerCase()
  }
  return undefined
}

function hasExplicitConfig(args: readonly string[], key: string): boolean {
  const prefix = `${key.toLowerCase()}=`
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--') break
    if (token === '-c' && i + 1 < args.length) {
      if (args[i + 1].toLowerCase().startsWith(prefix)) return true
      i += 1
      continue
    }
    if (token.startsWith('-c') && token.length > 2) {
      if (token.slice(2).toLowerCase().startsWith(prefix)) return true
    }
  }
  return false
}

export function isGitHookAllowedCommand(args: readonly string[]): boolean {
  const subcommand = resolveGitSubcommand(args)
  return Boolean(subcommand && GIT_USER_HOOK_SUBCOMMANDS.has(subcommand))
}

/**
 * 为 Git argv 前置安全 `-c` 参数；返回全新数组，不修改入参。
 */
export function hardenGitArgs(
  args: readonly string[],
  options: HardenGitArgsOptions = {}
): string[] {
  const prefix: string[] = []
  const platform = options.platform ?? process.platform
  const allowHooks = options.allowHooks ?? isGitHookAllowedCommand(args)

  if (!hasExplicitConfig(args, 'safe.bareRepository')) {
    prefix.push('-c', 'safe.bareRepository=explicit')
  }
  if (!allowHooks) {
    if (!hasExplicitConfig(args, 'core.hooksPath')) {
      prefix.push('-c', `core.hooksPath=${nullGitHooksPath(platform)}`)
    }
    if (!hasExplicitConfig(args, 'core.fsmonitor')) {
      prefix.push('-c', 'core.fsmonitor=false')
    }
  }
  if (options.quotePathFalse !== false && !hasExplicitConfig(args, 'core.quotePath')) {
    prefix.push('-c', 'core.quotePath=false')
  }

  return prefix.length ? [...prefix, ...args] : [...args]
}
