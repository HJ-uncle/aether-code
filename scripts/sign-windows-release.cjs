const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { appendFileSync, createReadStream, existsSync, lstatSync, readFileSync, realpathSync } = require('node:fs')
const { basename, isAbsolute, join, relative, resolve, sep } = require('node:path')

const root = resolve(__dirname, '..')
const roles = ['application', 'uninstaller', 'installer']
const journalName = '.windows-release-signing.jsonl'
const manifestName = 'windows-release-manifest.json'

function signingOptions(env = process.env) {
  const tool = env.AETHER_WIN_SIGNTOOL?.trim() || ''
  const thumbprint = env.AETHER_WIN_SIGN_THUMBPRINT?.trim().toUpperCase() || ''
  const subject = env.AETHER_WIN_SIGN_SUBJECT?.trim() || ''
  const timestamp = env.AETHER_WIN_SIGN_TIMESTAMP_URL?.trim() || ''
  if (!isAbsolute(tool) || basename(tool).toLowerCase() !== 'signtool.exe') {
    throw new Error('请设置 AETHER_WIN_SIGNTOOL 为批准的 Windows SDK SignTool 完整路径')
  }
  if (!/^[A-F0-9]{40}$/.test(thumbprint) || !subject || /[\r\n]/.test(subject)) {
    throw new Error('请设置 AETHER_WIN_SIGN_THUMBPRINT 和 AETHER_WIN_SIGN_SUBJECT，使用获批证书的指纹与完整 Subject')
  }
  if (['WIN_CSC_LINK', 'CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'CSC_KEY_PASSWORD'].some(key => env[key]) ||
      /^(?:true|1)$/i.test(env.ELECTRON_BUILDER_OFFLINE?.trim() || '')) {
    throw new Error('正式签名不接受 PFX 环境变量或禁用时间戳的离线模式')
  }
  let tsa
  try { tsa = new URL(timestamp) } catch { throw new Error('请配置批准的 RFC 3161 时间戳服务') }
  if (tsa.protocol !== 'https:' || tsa.username || tsa.password || tsa.search || tsa.hash) {
    throw new Error('AETHER_WIN_SIGN_TIMESTAMP_URL 必须是无凭据的 HTTPS RFC 3161 地址')
  }
  return { tool, thumbprint, subject, timestamp: tsa.href }
}

function releaseDirectory(dir) {
  const output = resolve(dir || '')
  if (!dir || !isAbsolute(dir) || !/^win-release-[A-Za-z0-9]+$/.test(relative(join(root, 'dist'), output))) {
    throw new Error('请通过 npm run release:win:x64 创建独立的发行产物目录')
  }
  return output
}

function artifactPaths({ name, version }) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('Windows 发行包名或版本格式无效')
  }
  const stem = `${name}-${version}-setup`
  return {
    application: join('win-unpacked', `${name}.exe`),
    uninstaller: `${stem}.__uninstaller.exe`,
    installer: `${stem}.exe`
  }
}

function signingRole(output, file, paths) {
  if (!isAbsolute(file)) throw new Error('签名目标必须是绝对路径')
  const candidate = relative(output, file)
  const role = roles.find(key => paths[key] === candidate)
  if (role) return role
  const vendor = join('win-unpacked', 'resources')
  if (candidate === join(vendor, 'update-helper.exe')) {
    runVerification('File', ['-Artifact', file])
    return null
  }
  if (candidate === join(vendor, 'elevate.exe') || [
    join(vendor, 'engine', 'win32-x64'),
    join(vendor, 'toolchains', 'win32-x64'),
    join(vendor, 'app.asar.unpacked', 'node_modules', 'node-pty')
  ].some(directory => candidate.startsWith(directory + sep))) return null
  throw new Error(`拒绝未知的 Windows 签名目标：${candidate}`)
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return `sha256:${hash.digest('hex')}`
}

function runChecked(command, args, operation) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true })
  if (result.error) throw new Error(`${operation}无法启动：${result.error.message}`)
  if (result.status !== 0) throw new Error(`${operation}失败（${result.signal ?? `退出码 ${result.status}`}）`)
}

function runVerification(mode, args = []) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  runChecked(powershell, ['-NoProfile', '-NonInteractive', '-File', join(__dirname, 'verify-windows-release.ps1'),
    '-Mode', mode, ...args], `Windows 发行验签 (${mode})`)
}

async function assertVendorCopies(output) {
  const packaged = join(output, 'win-unpacked', 'resources')
  const toolchains = join('toolchains', 'win32-x64')
  const files = ['node/node.exe', 'python/python.exe', 'git/cmd/git.exe'].map(file => [
    join(root, 'resources', toolchains, file), join(packaged, toolchains, file)
  ])
  for (const file of ['prebuilds/win32-x64/winpty-agent.exe', 'prebuilds/win32-x64/conpty/OpenConsole.exe']) {
    const name = join('node_modules', 'node-pty', file)
    files.push([join(root, name), join(packaged, 'app.asar.unpacked', name)])
  }
  for (const [staged, copied] of files) {
    if (await sha256(staged) !== await sha256(copied)) {
      throw new Error(`打包后的供应商工具与来源字节不一致：${relative(packaged, copied)}`)
    }
  }
}

function readSigningJournal(output) {
  const journal = join(output, journalName)
  return existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
}

function readReleaseDigests(entries) {
  if (entries.length !== roles.length || roles.some((role, index) =>
    entries[index]?.role !== role || !/^sha256:[0-9a-f]{64}$/.test(entries[index].sha256))) {
    throw new Error('Windows 签名记录不完整，必须依次验签主程序、卸载器和安装包')
  }
  return Object.fromEntries(entries.map(({ role, sha256 }) => [role, sha256]))
}

async function makeManifest(app, output, options, engineBuildId) {
  const paths = artifactPaths(app)
  const digests = readReleaseDigests(readSigningJournal(output))
  for (const role of ['application', 'installer']) {
    if (await sha256(join(output, paths[role])) !== digests[role]) {
      throw new Error(`打包后的签名产物与签名记录不一致：${role}`)
    }
  }
  return {
    schemaVersion: 1,
    platform: 'win32-x64',
    name: app.name,
    version: app.version,
    engineBuildId,
    publisher: { subject: options.subject, thumbprint: options.thumbprint },
    sha256: digests
  }
}

async function sign({ path: file, hash, isNest }) {
  const output = releaseDirectory(process.env.AETHER_WIN_RELEASE_OUTPUT)
  const role = signingRole(output, file, artifactPaths(require('../package.json')))
  if (!role) return
  if (hash !== 'sha256' || isNest) throw new Error('正式发行仅允许单次 SHA-256 签名')
  const info = lstatSync(file)
  if (!info.isFile() || info.nlink !== 1 || relative(realpathSync(file), resolve(file))) {
    throw new Error(`签名目标不是本轮发行目录中的独立文件：${role}`)
  }
  const entries = readSigningJournal(output)
  if (roles[entries.length] !== role) throw new Error(`Windows 签名顺序异常：${role}`)

  const options = signingOptions()
  runChecked(options.tool, ['sign', '/s', 'My', '/sha1', options.thumbprint, '/fd', 'SHA256',
    '/tr', options.timestamp, '/td', 'SHA256', file], `SignTool 签名 ${role}`)
  runVerification('File', ['-Artifact', file])
  appendFileSync(join(output, journalName), `${JSON.stringify({ role, sha256: await sha256(file) })}\n`, 'utf8')
}

module.exports = { artifactPaths, assertVendorCopies, makeManifest, manifestName, releaseDirectory, runVerification, sha256, sign, signingOptions, signingRole }
