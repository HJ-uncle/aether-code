/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { execFileSync } from 'node:child_process'
import { get } from 'node:https'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import windows from '../sign-windows-release.cjs'
import { localContext, commitPair, serve } from './local-feed.mjs'

async function main() {
  const [action, ...args] = process.argv.slice(2)
  if (
    !['serve', 'publish', 'status'].includes(action) ||
    args.length !== (action === 'publish' ? 3 : 0)
  )
    throw new Error(
      '用法: npm run updates:serve | updates:status | updates:publish -- <新发行目录> <当前发行目录> <兼容审阅.json>'
    )
  const ctx = await localContext()
  if (action === 'serve') {
    const close = await serve(ctx)
    console.log(`本机更新服务已启动 ${ctx.url}/status (PID ${process.pid})；按 Ctrl+C 停止`)
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    return
  }
  if (action === 'status') {
    const response = await new Promise((ok, fail) => {
      const req = get(`${ctx.url}/status`, { ca: ctx.identity.cert, rejectUnauthorized: true }, ok)
      req.on('error', fail)
      req.setTimeout(5000, () => req.destroy(new Error('本机服务响应超时')))
    })
    if (response.statusCode !== 200) throw new Error('本机服务未就绪')
    for await (const data of response) process.stdout.write(data)
    console.log()
    return
  }
  const [target, previous, review] = args.map((p) => resolve(p))
  const versions = []
  for (const dir of [previous, target]) {
    const file = join(dir, windows.manifestName)
    const { version, localFeed } = JSON.parse(await readFile(file, 'utf8'))
    if (
      localFeed?.url !== ctx.url ||
      localFeed?.publicKey !== ctx.identity.publicKey ||
      localFeed?.cert !== ctx.identity.cert
    )
      throw new Error('只能推送同一本机更新源构建的签名包，请使用 build:win:local')
    windows.runVerification('Candidate', ['-Manifest', file])
    windows.runVerification('File', [
      '-Artifact',
      join(dir, 'win-unpacked', 'resources', 'update-helper.exe')
    ])
    versions.push(version)
  }
  const base = `${ctx.url}/${versions.join('--')}/`
  const script = fileURLToPath(new URL('../verify-update-release.mjs', import.meta.url))
  const payload = JSON.parse(
    execFileSync(process.execPath, [script, target, base, 'stable', previous, review], {
      encoding: 'utf8'
    })
  )
  await commitPair(ctx, payload, target, previous, (file) =>
    windows.runVerification('File', ['-Artifact', file])
  )
  console.log(
    `已发布 ${versions.join(' → ')}。在线服务将通知客户端；若未启动，请运行 npm run updates:serve。`
  )
}
main().catch((error) => {
  console.error('[updates]', error.message)
  process.exitCode = 1
})
