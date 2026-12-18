import { spawn } from 'node:child_process'
import { constants, statSync, writeFileSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

interface Input {
  directory: string
  target: string
  previous: string
  version: string
  restart: boolean
  publisher: string
  targetSha512: string
  previousVersion: string
  previousSha512: string
}

function marker(directory: string, version: string): string {
  if (!/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version)) throw new Error('无效更新版本')
  return join(directory, `pending-${version}.json`)
}

export function isQuarantined(directory: string, version: string): boolean {
  return !!statSync(marker(directory, version), { throwIfNoEntry: false })
}

const transactionName = /^txn-[a-zA-Z0-9]{6}$/
const damaged = '更新事务记录不完整或不一致，已暂停更新。请核对安装状态，必要时手动修复。'
const interrupted = '上次安装未完成或结果未知，已暂停更新。请先确认安装结果或手动修复。'
const rollbackInterrupted = '上次回滚未完成或结果未知，已暂停更新。请先手动核对并修复安装。'
const waiting = '正在等待新版本健康确认，暂不能继续更新。'

async function record(path: string): Promise<string> {
  const info = await lstat(path)
  if (!info.isFile() || info.size > 65536 || info.nlink !== 1) throw new Error(damaged)
  return readFile(path, 'utf8')
}

// Read both sides of the journal. A missing pending file alone does not prove a commit:
// the only commit receipt is the marker atomically moved into its own transaction folder.
async function inspectJournal(directory: string, version: string): Promise<string | null> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const pending = new Set(entries.filter((e) => e.name.startsWith('pending-')).map((e) => e.name))
  let reason: string | null = null
  for (const entry of entries) {
    const id = entry.name
    if (!id.startsWith('txn-')) continue
    if (!entry.isDirectory() || !transactionName.test(id)) return damaged
    const folder = join(directory, id)
    const files = new Set(await readdir(folder))
    // An unsigned/missing worker can leave its staging directory, but cannot have run an installer.
    if ([...files].every((name) => name === 'update-helper.exe')) continue
    if (files.has('phase.tmp')) return damaged
    const phase = await record(join(folder, 'phase'))
    const request = JSON.parse(await record(join(folder, 'transaction.json')))
    if (
      request.app !== process.execPath ||
      request.directory !== directory ||
      typeof request.version !== 'string'
    )
      return damaged
    const path = marker(directory, request.version)
    const healthy = files.has('healthy.json')
    const rollback = files.has('rollback-started')
    if (rollback && (await record(join(folder, 'rollback-started'))) !== request.version)
      return damaged
    if (phase === 'refused' || phase === 'waiting') {
      if (healthy || rollback || (phase === 'waiting' && files.has('authorized'))) return damaged
      continue
    }
    if (!files.has('authorized') || files.has('cancelled')) return damaged
    const receipt = JSON.parse(await record(healthy ? join(folder, 'healthy.json') : path))
    if (receipt.transaction !== id || receipt.app !== process.execPath) return damaged
    if (healthy) {
      if (phase !== 'awaiting-health' || rollback) return damaged
      continue
    }
    if (!pending.delete(`pending-${request.version}.json`)) return damaged
    if (phase === 'rolled-back') {
      if (!rollback || version === request.version) return rollbackInterrupted
      continue
    }
    if (rollback || phase.startsWith('rollback-') || phase === 'rolling-back')
      return rollbackInterrupted
    if (phase === 'verification-failed' || phase === 'blocked') continue
    if (phase !== 'awaiting-health' || request.version !== version) return interrupted
    reason = waiting
  }
  return pending.size ? damaged : reason
}

export async function inspectInterruptedUpdate(
  directory: string,
  version: string
): Promise<string | null> {
  try {
    return await inspectJournal(directory, version)
  } catch {
    return damaged
  }
}

// Only a successful boot of this installation/version may commit the pending transaction.
export async function confirmHealthy(directory: string, version: string): Promise<void> {
  const path = marker(directory, version)
  try {
    if (!isQuarantined(directory, version)) return
    if ((await inspectInterruptedUpdate(directory, version)) !== waiting) return
    const { app, transaction } = JSON.parse(await record(path))
    if (app !== process.execPath || !transactionName.test(transaction)) return
    const folder = join(directory, transaction)
    if ((await readFile(join(folder, 'phase'), 'utf8')) !== 'awaiting-health') return
    await rename(path, join(folder, 'healthy.json'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function prepareHelper(input: Input): Promise<(clean: boolean) => void> {
  if (
    process.platform !== 'win32' ||
    !input.publisher.trim() ||
    isQuarantined(input.directory, input.version)
  ) {
    throw new Error('更新助手不可用')
  }
  await mkdir(input.directory, { recursive: true })
  const folder = await mkdtemp(join(input.directory, 'txn-'))
  const helper = join(folder, 'update-helper.exe')
  // The installer replaces resources; never run the worker from the installation itself.
  await copyFile(join(process.resourcesPath, 'update-helper.exe'), helper, constants.COPYFILE_EXCL)
  const powershell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  // The verifier holds a deny-write/delete handle until CreateProcess has opened the image.
  const verifier = spawn(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $f=[IO.File]::OpenRead($env:UPDATE_FILE); " +
        'try { $s=Get-AuthenticodeSignature -LiteralPath $env:UPDATE_FILE; ' +
        "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -cne $env:UPDATE_SUBJECT) { exit 1 }; " +
        '$out=[Console]::OpenStandardOutput(); $out.WriteByte(1); $out.Flush(); [void][Console]::ReadLine() } finally { $f.Dispose() }'
    ],
    {
      windowsHide: true,
      timeout: 10000,
      env: { ...process.env, UPDATE_FILE: helper, UPDATE_SUBJECT: input.publisher }
    }
  )
  await new Promise<void>((resolve, reject) => {
    function fail(): void {
      verifier.stdin.destroy()
      reject(new Error('更新助手签名无效'))
    }
    verifier.once('error', fail).once('exit', fail)
    verifier.stdin.on('error', fail)
    verifier.stdout.once('error', fail).once('data', (data: Buffer) => {
      if (data[0] !== 1 || verifier.exitCode !== null || verifier.killed) return fail()
      resolve()
    })
  })

  return new Promise((resolve, reject) => {
    const child = spawn(helper, [], {
      cwd: folder,
      windowsHide: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    verifier.stdin.end()
    let settled = false
    const timer = setTimeout(failed, 15000)
    function failed(): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('更新助手未就绪或存在其他实例'))
    }
    child.once('error', failed).once('exit', failed)
    child.stdin.on('error', failed)
    child.stdout.on('error', failed).once('data', (data: Buffer) => {
      if (settled || data[0] !== 1) return failed()
      settled = true
      clearTimeout(timer)
      child.stdout.destroy()
      child.unref()
      let done = false
      resolve((clean) => {
        if (done) return
        done = true
        // Called at final shutdown: asynchronous IPC could be lost on process exit.
        try {
          writeFileSync(join(folder, clean ? 'authorized' : 'cancelled'), '', { flag: 'wx' })
        } catch {
          /* Missing authorization is always a refusal. */
        }
      })
    })
    // No mutable command file is accepted on disk. The worker persists a diagnostic snapshot only.
    child.stdin.end(JSON.stringify({ ...input, app: process.execPath, pid: process.pid }) + '\n')
  })
}
