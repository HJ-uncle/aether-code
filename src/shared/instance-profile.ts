export interface LaunchInstanceRequest {
  readonly mode: 'default' | 'named' | 'new'
  readonly id: string | null
}

export interface ParseLaunchInstanceOptions {
  readonly isPackaged?: boolean
}

const INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function hasExplicitUserDataDir(argv: readonly string[]): boolean {
  return argv.some((value) => value === '--user-data-dir' || value.startsWith('--user-data-dir='))
}

/** Parse the profile flags without touching Electron or the filesystem.
 * Unpackaged launches (dev/preview/scripts) default to the isolated `dev`
 * profile unless an explicit `--user-data-dir` is already isolating them. */
export function parseLaunchInstance(
  argv: readonly string[],
  nonce = 'generated',
  options?: ParseLaunchInstanceOptions
): LaunchInstanceRequest {
  if (argv.some((value) => value === '--new-instance')) {
    return { mode: 'new', id: `instance-${nonce}` }
  }
  const argument = argv.find((value) => value.startsWith('--aether-instance='))
  if (!argument) {
    if (options?.isPackaged === false && !hasExplicitUserDataDir(argv)) {
      return { mode: 'named', id: 'dev' }
    }
    return { mode: 'default', id: null }
  }
  const value = argument.slice('--aether-instance='.length).trim()
  if (!INSTANCE_ID.test(value))
    throw new Error('无效的引擎实例标识：须以字母或数字开头，仅可使用字母、数字、点、下划线或短横线（最多 64 个字符）')
  return { mode: 'named', id: value }
}
