/**
 * 引擎子进程生命周期管理
 *
 * 来源：ai-agent-engine/sdk-package/src/embedded/processManager.ts
 * 逻辑与上游保持一致，差异有两点：
 *   1. 返回 ChildProcess 引用，使上层能记录 PID（用于退出时回收孤儿进程）
 *   2. 日志转发加统一前缀，便于主进程日志面板过滤
 *
 * 内联原因见 port-finder.ts 顶部说明。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { logger, redactEngineLogLine } from '../logger'
import { observeProcessLifecycle, type ProcessLifecycle } from './process-lifecycle'

const stopTasks = new WeakMap<ChildProcess, Promise<void>>()

export interface StartProcessOptions {
  /** node 可执行文件路径（默认 process.execPath） */
  nodePath?: string
  /** Packaged runtimes execute from writable state rather than installation resources. */
  cwd?: string
  /** 引擎入口脚本绝对路径 */
  binPath: string
  /** 监听端口，注入为 AETHER_ENGINE_PORT */
  port: number
  /** SQLite 数据库文件路径，注入为 DATA_DIR */
  dataDir?: string
  /** 额外环境变量（优先级高于 process.env） */
  env?: Record<string, string>
  /** 本地双向 JSON-RPC 控制面凭据（仅本地嵌入式模式注入） */
  rpc?: {
    pipePath: string
    token: string
  }
  /** Private control pipe for a desktop-owned engine. */
  adminWindowIpc?: boolean
  /** 子进程意外退出回调 */
  onExit?: (code: number | null, signal: string | null) => void
}

export interface ProcessHandle {
  process: ChildProcess
  port: number
  /** 子进程 PID；spawn 失败时为 undefined */
  pid: number | undefined
  lifecycle: ProcessLifecycle
  /** Bounded SIGTERM/SIGKILL; resolves only after observed exit and pipe close. */
  stop: (timeoutMs?: number) => Promise<void>
}

/**
 * 精确大小写地查找名为 SKILLs 的子目录。
 *
 * 不能用 fs.existsSync(path.join(dir, 'SKILLs'))：Windows 的 NTFS 大小写不敏感，
 * 而引擎编译产物里有 dist/skills/（src/skills 的编译结果），
 * 会被误判为技能目录，导致真正的 SKILLs/ 永远找不到、技能数为 0。
 * Linux/macOS 区分大小写不会踩到，因此这是 Windows 专有缺陷。
 */
function findExactSkillsDir(parent: string): string | null {
  try {
    const entries = fs.readdirSync(parent, { withFileTypes: true })
    const hit = entries.find((entry) => entry.isDirectory() && entry.name === 'SKILLs')
    return hit ? path.join(parent, hit.name) : null
  } catch {
    return null
  }
}

/**
 * 定位 SKILLS_ROOT：从入口目录向上最多 3 级，找第一个含 SKILLs/ 的目录。
 * 兼容 <pkg>/main.js 与 <pkg>/dist/main.js 两种布局。
 */
function resolveSkillsRoot(startDir: string): string {
  let dir = startDir
  for (let i = 0; i < 3; i++) {
    const found = findExactSkillsDir(dir)
    if (found) return found
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return path.join(startDir, 'SKILLs')
}

export function startProcess(opts: StartProcessOptions): ProcessHandle {
  const nodePath = opts.nodePath ?? process.execPath
  const binDir = path.dirname(opts.binPath)

  const callerEnv = opts.env ?? {}
  // Keep an explicit launcher environment (including the test/development
  // process environment) ahead of package auto-discovery.  runtimeEnvironment
  // commonly passes an empty override object, so checking only callerEnv here
  // silently replaced SKILLS_ROOT inherited from the Electron process with
  // the bundled runtime's empty SKILLs directory.
  const skillsRootEnv: Record<string, string> = callerEnv['SKILLS_ROOT'] || process.env.SKILLS_ROOT
    ? {}
    : { SKILLS_ROOT: resolveSkillsRoot(binDir) }

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    // Dedicated keys separate the listener from project server settings.
    AETHER_ENGINE_PORT: String(opts.port),
    AETHER_ENGINE_HOST: '127.0.0.1',
    // 关闭颜色，避免 ANSI 序列污染日志面板
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...(opts.dataDir ? { DATA_DIR: opts.dataDir } : {}),
    ...(opts.rpc ? { AETHER_RPC_PIPE: opts.rpc.pipePath, AETHER_RPC_TOKEN: opts.rpc.token } : {}),
    ...skillsRootEnv,
    ...callerEnv
  }

  // Older imported runtimes still consume PORT/HOST. New runtimes consume this
  // one-shot snapshot before loading project .env files or business modules.
  env.AETHER_ENGINE_PROJECT_ENV = JSON.stringify({
    version: 1,
    PORT: env.PORT ?? null,
    HOST: env.HOST ?? null
  })
  env.PORT = env.AETHER_ENGINE_PORT
  env.HOST = env.AETHER_ENGINE_HOST

  const child = spawn(nodePath, [opts.binPath], {
    cwd: opts.cwd ?? binDir,
    windowsHide: true,
    env,
    // Keep a direct child handle for owned cleanup; detached:false is not a
    // guarantee that OS descendants will terminate when the desktop exits.
    detached: false,
    stdio: opts.adminWindowIpc ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe']
  })
  const lifecycle = observeProcessLifecycle(child)

  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')
  let stdoutRemainder = ''
  let stderrRemainder = ''
  const emitStdout = (line: string): void => {
    if (line.trim()) logger.engine(redactEngineLogLine(line, env))
  }
  const emitStderr = (line: string): void => {
    // 运行时噪音过滤：punycode 的 DEP0040 弃用警告来自 Electron 的 Node
    // 运行层（引擎与依赖用的都是用户land版 punycode），用户既修不了也不
    // 需要关心，显示出来只会让人以为引擎出错了。警告固定三行，
    // 中间一行只有 "userland alternative" 可匹配。
    if (
      line.includes('[DEP0040]') ||
      line.includes('userland alternative') ||
      line.includes('--trace-deprecation')
    ) return
    if (line.trim()) logger.engineError(redactEngineLogLine(line, env))
  }
  const consume = (text: string, stderr: boolean): void => {
    const pending = stderr ? stderrRemainder : stdoutRemainder
    const lines = (pending + text).split('\n')
    const tail = lines.pop() ?? ''
    if (stderr) {
      for (const line of lines) emitStderr(line)
      stderrRemainder = tail
    } else {
      for (const line of lines) emitStdout(line)
      stdoutRemainder = tail
    }
  }
  const flush = (stderr: boolean): void => {
    const decoder = stderr ? stderrDecoder : stdoutDecoder
    const line = (stderr ? stderrRemainder : stdoutRemainder) + decoder.end()
    if (stderr) stderrRemainder = ''
    else stdoutRemainder = ''
    if (line) (stderr ? emitStderr : emitStdout)(line)
  }
  child.stdout?.on('data', (chunk: Buffer) => consume(stdoutDecoder.write(chunk), false))
  child.stdout?.on('end', () => flush(false))
  child.stderr?.on('data', (chunk: Buffer) => consume(stderrDecoder.write(chunk), true))
  child.stderr?.on('end', () => flush(true))

  child.on('exit', (code, signal) => {
    opts.onExit?.(code, signal)
  })

  return {
    process: child,
    port: opts.port,
    pid: child.pid,
    lifecycle,
    stop: (timeoutMs = 5000) => stopProcess(child, timeoutMs)
  }
}

/** Share the eager observation and signal sequence with the original handle. */
export function stopProcess(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  let task = stopTasks.get(child)
  if (!task) {
    task = observeProcessLifecycle(child).stop(timeoutMs).then(() => undefined)
    stopTasks.set(child, task)
  }
  return task
}
