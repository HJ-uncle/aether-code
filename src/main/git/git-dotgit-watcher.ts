import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'

const DEFAULT_DEBOUNCE_MS = 600
const IGNORED_LOCK_PATTERN = /(?:^|[/\\])(?:[^/\\]+\.lock|\.watchman-cookie-[^/\\]*|ORIG_HEAD\.lock|FETCH_HEAD\.lock)$/i

/** 过滤 Git 自身瞬态锁文件，避免监听触发死循环刷新 */
export function shouldIgnoreDotGitChange(filename: string | null | undefined): boolean {
  if (!filename) return false
  const normalized = filename.replace(/\\/g, '/')
  if (IGNORED_LOCK_PATTERN.test(normalized)) return true
  if (normalized.endsWith('.tmp') || normalized.startsWith('objects/')) return true
  return false
}

/** 解析仓库对应的 .git 真实目录（兼容 worktree / submodule 的 .git 文件 gitdir 指针） */
export function resolveDotGitDir(cwd: string): string | null {
  let current = path.resolve(cwd)
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(current, '.git')
    if (existsSync(dotGit)) {
      try {
        const stat = statSync(dotGit)
        if (stat.isDirectory()) return dotGit
        if (stat.isFile()) {
          const content = readFileSync(dotGit, 'utf8')
          const match = /^gitdir:\s*(.+)$/im.exec(content)
          if (match?.[1]) {
            const target = path.resolve(current, match[1].trim())
            if (existsSync(target) && statSync(target).isDirectory()) return target
          }
        }
      } catch {
        return null
      }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

interface WatcherEntry {
  dotGitDir: string
  watcher: FSWatcher
  timer: ReturnType<typeof setTimeout> | null
  subscribers: Map<string, (cwd: string) => void>
  cwds: Map<string, string>
}

const activeWatchers = new Map<string, WatcherEntry>()

function watcherKey(dotGitDir: string): string {
  return process.platform === 'win32' ? dotGitDir.toLowerCase() : dotGitDir
}

/** 开始监听指定仓库的 .git 目录变更（带防抖与多订阅者引用计数） */
export function startDotGitWatch(
  cwd: string,
  subscriberId: string,
  onChange: (cwd: string) => void,
  debounceMs = DEFAULT_DEBOUNCE_MS
): boolean {
  const dotGitDir = resolveDotGitDir(cwd)
  if (!dotGitDir) return false
  const key = watcherKey(dotGitDir)
  let entry = activeWatchers.get(key)
  if (!entry) {
    try {
      const watcher = watch(dotGitDir, { persistent: false }, (_eventType, filename) => {
        if (shouldIgnoreDotGitChange(typeof filename === 'string' ? filename : null)) return
        const current = activeWatchers.get(key)
        if (!current) return
        if (current.timer) clearTimeout(current.timer)
        current.timer = setTimeout(() => {
          current.timer = null
          for (const [subId, cb] of current.subscribers) {
            const subCwd = current.cwds.get(subId) ?? cwd
            try {
              cb(subCwd)
            } catch {
              /* listener errors must not break other subscribers */
            }
          }
        }, debounceMs)
      })
      watcher.on('error', () => {
        stopAllForKey(key)
      })
      entry = {
        dotGitDir,
        watcher,
        timer: null,
        subscribers: new Map(),
        cwds: new Map()
      }
      activeWatchers.set(key, entry)
    } catch {
      return false
    }
  }
  entry.subscribers.set(subscriberId, onChange)
  entry.cwds.set(subscriberId, cwd)
  return true
}

function stopAllForKey(key: string): void {
  const entry = activeWatchers.get(key)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  try {
    entry.watcher.close()
  } catch {
    /* ignore close error */
  }
  activeWatchers.delete(key)
}

/** 停止指定订阅者对仓库 .git 目录的监听；最后一个订阅者退出时自动关闭句柄 */
export function stopDotGitWatch(subscriberId: string, cwd?: string): void {
  if (cwd) {
    const dotGitDir = resolveDotGitDir(cwd)
    if (dotGitDir) {
      const key = watcherKey(dotGitDir)
      const entry = activeWatchers.get(key)
      if (entry) {
        entry.subscribers.delete(subscriberId)
        entry.cwds.delete(subscriberId)
        if (entry.subscribers.size === 0) stopAllForKey(key)
      }
      return
    }
  }
  for (const [key, entry] of activeWatchers) {
    entry.subscribers.delete(subscriberId)
    entry.cwds.delete(subscriberId)
    if (entry.subscribers.size === 0) stopAllForKey(key)
  }
}
