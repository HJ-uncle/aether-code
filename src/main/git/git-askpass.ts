import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

export type GitAskpassKind = 'username' | 'password' | 'ssh-passphrase' | 'ssh-host-key' | 'other'

export interface GitAskpassRequest {
  requestId: string
  prompt: string
  kind: GitAskpassKind
  secret: boolean
}

const PROMPT_TIMEOUT_MS = 120_000

/** 根据 Git / SSH 传入的英文提示文本分类认证类型，决定前端输入框是否掩码 */
export function classifyAskpassPrompt(prompt: string): { kind: GitAskpassKind; secret: boolean } {
  const lower = prompt.toLowerCase()
  if (/username|user name|login/i.test(lower)) {
    return { kind: 'username', secret: false }
  }
  if (/passphrase|enter pin/i.test(lower)) {
    return { kind: 'ssh-passphrase', secret: true }
  }
  if (/password|token|passcode/i.test(lower)) {
    return { kind: 'password', secret: true }
  }
  if (/continue connecting|yes\/no|fingerprint/i.test(lower)) {
    return { kind: 'ssh-host-key', secret: false }
  }
  return { kind: 'other', secret: true }
}

type AskpassPrompter = (req: GitAskpassRequest) => void

let server: Server | null = null
let scriptPath: string | null = null
let serverPort = 0
let authToken = ''
let prompter: AskpassPrompter | null = null

const pendingRequests = new Map<string, {
  resolve: (value: string | null) => void
  timer: ReturnType<typeof setTimeout>
}>()

export function setGitAskpassPrompter(fn: AskpassPrompter | null): void {
  prompter = fn
}

export function resolveGitAskpassReply(requestId: string, value: string | null): boolean {
  const pending = pendingRequests.get(requestId)
  if (!pending) return false
  clearTimeout(pending.timer)
  pendingRequests.delete(requestId)
  pending.resolve(value)
  return true
}

function requestCredentialFromRenderer(prompt: string): Promise<string | null> {
  if (!prompter) return Promise.resolve(null)
  const requestId = randomUUID()
  const { kind, secret } = classifyAskpassPrompt(prompt)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId)
      resolve(null)
    }, PROMPT_TIMEOUT_MS)
    pendingRequests.set(requestId, { resolve, timer })
    try {
      prompter?.({ requestId, prompt, kind, secret })
    } catch {
      clearTimeout(timer)
      pendingRequests.delete(requestId)
      resolve(null)
    }
  })
}

function createAskpassHelperScript(port: number, token: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'aether-git-askpass-'))
  const jsFile = path.join(dir, 'askpass.cjs')
  const jsBody = [
    "const http = require('node:http');",
    "if (process.env.AETHER_GIT_ASKPASS_SILENT === '1') process.exit(1);",
    "const prompt = process.argv.slice(2).join(' ') || '';",
    `const body = JSON.stringify({ prompt });`,
    `const req = http.request({ hostname: '127.0.0.1', port: ${port}, path: '/askpass', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Aether-Token': '${token}', 'Content-Length': Buffer.byteLength(body) } }, (res) => {`,
    "  let data = '';",
    "  res.on('data', (c) => { data += c; });",
    "  res.on('end', () => {",
    "    if (res.statusCode !== 200) process.exit(1);",
    "    process.stdout.write(data);",
    "    process.exit(0);",
    "  });",
    "});",
    "req.on('error', () => process.exit(1));",
    "req.write(body);",
    "req.end();"
  ].join('\n')
  writeFileSync(jsFile, jsBody, 'utf8')

  if (process.platform === 'win32') {
    const cmdFile = path.join(dir, 'askpass.cmd')
    const cmdBody = `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${jsFile}" %*\r\n`
    writeFileSync(cmdFile, cmdBody, 'utf8')
    return cmdFile
  }

  const shFile = path.join(dir, 'askpass.sh')
  const shBody = `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${jsFile}" "$@"\n`
  writeFileSync(shFile, shBody, 'utf8')
  chmodSync(shFile, 0o700)
  return shFile
}

/** 启动主进程本地 Askpass 服务（幂等），供 GIT_ASKPASS / SSH_ASKPASS 回调 */
export async function ensureGitAskpass(): Promise<boolean> {
  if (server && scriptPath) return true
  authToken = randomBytes(24).toString('hex')
  const srv = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/askpass' || req.headers['x-aether-token'] !== authToken) {
      res.writeHead(403)
      res.end()
      return
    }
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 16_384) req.destroy()
    })
    req.on('end', () => {
      let prompt = ''
      try {
        const parsed = JSON.parse(raw) as { prompt?: unknown }
        if (typeof parsed.prompt === 'string') prompt = parsed.prompt
      } catch {
        /* ignore malformed json */
      }
      void requestCredentialFromRenderer(prompt).then((value) => {
        if (value === null) {
          res.writeHead(401)
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(value)
      })
    })
  })

  return new Promise((resolve) => {
    srv.once('error', () => resolve(false))
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        resolve(false)
        return
      }
      server = srv
      serverPort = addr.port
      scriptPath = createAskpassHelperScript(serverPort, authToken)
      resolve(true)
    })
  })
}

/** 返回注入到 Git 子进程的 Askpass 环境变量（未启动时返回空对象） */
export function gitAskpassEnv(): Record<string, string> {
  if (!scriptPath) return {}
  return {
    GIT_ASKPASS: scriptPath,
    SSH_ASKPASS: scriptPath,
    SSH_ASKPASS_REQUIRE: 'force'
  }
}
