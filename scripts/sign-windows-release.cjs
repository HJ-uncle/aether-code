const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { appendFileSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } = require('node:fs')
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path')

const root = resolve(__dirname, '..')
const roles = ['application', 'uninstaller', 'installer']
const journalName = '.windows-release-signing.jsonl'
const manifestName = 'windows-release-manifest.json'
const SHA256_HEX = /^[a-f0-9]{64}$/
const SHA256_TAGGED = /^sha256:[a-f0-9]{64}$/

const nativeEngineHelpers = [
  {
    id: 'command-supervisor',
    relDir: 'core/command-jobs/assets',
    exeName: 'command-supervisor.exe',
    shaName: 'command-supervisor.sha256',
    relExe: 'core/command-jobs/assets/command-supervisor.exe'
  },
  {
    id: 'aether-sandbox-runner',
    relDir: 'core/command-jobs/assets',
    exeName: 'aether-sandbox-runner.exe',
    shaName: 'aether-sandbox-runner.sha256',
    relExe: 'core/command-jobs/assets/aether-sandbox-runner.exe'
  },
  {
    id: 'aether-desktop-cua',
    relDir: 'tools/desktop/assets',
    exeName: 'aether-desktop-cua.exe',
    shaName: 'aether-desktop-cua.sha256',
    relExe: 'tools/desktop/assets/aether-desktop-cua.exe'
  }
]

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

function signBinaryWithOptions(file, options, label) {
  runChecked(options.tool, ['sign', '/s', 'My', '/sha1', options.thumbprint, '/fd', 'SHA256',
    '/tr', options.timestamp, '/td', 'SHA256', file], `SignTool 签名 ${label}`)
}

function readDigestHexFile(filePath, label) {
  const info = lstatSync(filePath, { throwIfNoEntry: false })
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
    throw new Error(`缺少有效的校验文件（${label}）：${filePath}`)
  }
  const digest = readFileSync(filePath, 'utf8').trim().split(/\s+/, 1)[0]?.toLowerCase() || ''
  if (!SHA256_HEX.test(digest)) {
    throw new Error(`校验文件格式无效（${label}）：${filePath}`)
  }
  return digest
}

async function stageAndSignEngineNativeHelpers(engineRoot, stagingDir, options, deps = {}) {
  const dirInfo = lstatSync(stagingDir, { throwIfNoEntry: false })
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`原生辅助程序签名临时目录无效：${stagingDir}`)
  }
  const canonicalStaging = realpathSync(stagingDir)
  const signFile = deps.signFile || ((file, opts, label) => signBinaryWithOptions(file, opts, label))
  const verifyFile = deps.verifyFile || ((file) => runVerification('File', ['-Artifact', file]))
  const assets = {}

  for (const helper of nativeEngineHelpers) {
    const srcExe = join(engineRoot, 'src', ...helper.relDir.split('/'), helper.exeName)
    const srcSha = join(engineRoot, 'src', ...helper.relDir.split('/'), helper.shaName)
    const srcInfo = lstatSync(srcExe, { throwIfNoEntry: false })
    if (!srcInfo || srcInfo.isSymbolicLink() || !srcInfo.isFile() || srcInfo.size <= 0) {
      throw new Error(`缺少待签名的引擎原生辅助程序：${helper.relExe}`)
    }
    const expectedUnsignedHex = readDigestHexFile(srcSha, helper.shaName)
    const actualUnsignedHex = (await sha256(srcExe)).slice('sha256:'.length)
    if (actualUnsignedHex !== expectedUnsignedHex) {
      throw new Error(`待签名的引擎原生辅助程序与源码校验不一致：${helper.relExe}`)
    }

    const stagedExe = join(canonicalStaging, ...helper.relDir.split('/'), helper.exeName)
    const stagedSha = join(canonicalStaging, ...helper.relDir.split('/'), helper.shaName)
    mkdirSync(dirname(stagedExe), { recursive: true })
    copyFileSync(srcExe, stagedExe)

    // Sign first, verify Authenticode + timestamp, then compute and write SHA-256.
    await signFile(stagedExe, options, helper.id)
    await verifyFile(stagedExe, options, helper.id)

    const signedInfo = lstatSync(stagedExe)
    if (!signedInfo.isFile() || signedInfo.isSymbolicLink() || signedInfo.size <= 0) {
      throw new Error(`签名后的引擎原生辅助程序无效：${helper.relExe}`)
    }
    const signedTaggedSha = await sha256(stagedExe)
    const signedHex = signedTaggedSha.slice('sha256:'.length)
    writeFileSync(stagedSha, `${signedHex}  ${helper.exeName}\n`, 'utf8')
    assets[helper.relExe] = {
      sha256: signedTaggedSha,
      bytes: signedInfo.size
    }
  }

  const manifest = {
    schemaVersion: 1,
    signed: true,
    publisher: { subject: options.subject, thumbprint: options.thumbprint },
    signedAtUtc: new Date().toISOString(),
    assets
  }
  writeFileSync(join(canonicalStaging, 'native-signing-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

function verifySignedNativeBundleManifest(bundleManifest, expectedNativeManifest, options) {
  const nativeAssets = bundleManifest?.nativeAssets
  if (!nativeAssets || nativeAssets.signed !== true) {
    throw new Error('引擎 bundle-manifest.json 未声明已签名的原生辅助程序')
  }
  if (nativeAssets.publisher?.thumbprint !== options.thumbprint || nativeAssets.publisher?.subject !== options.subject) {
    throw new Error('引擎 bundle-manifest.json 的原生辅助程序签名证书与本次发行配置不一致')
  }
  const files = nativeAssets.files || {}
  const verifiedDigests = {}
  for (const helper of nativeEngineHelpers) {
    const expected = expectedNativeManifest?.assets?.[helper.relExe]?.sha256
    const actual = files[helper.relExe]?.sha256
    if (!SHA256_TAGGED.test(expected || '') || actual !== expected) {
      throw new Error(`引擎 bundle-manifest.json 中的原生辅助程序哈希与签名结果不一致：${helper.relExe}`)
    }
    verifiedDigests[helper.relExe] = actual
  }
  return verifiedDigests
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

async function makeManifest(app, output, options, engineBuildId, nativeHelpers) {
  const paths = artifactPaths(app)
  const digests = readReleaseDigests(readSigningJournal(output))
  for (const role of ['application', 'installer']) {
    if (await sha256(join(output, paths[role])) !== digests[role]) {
      throw new Error(`打包后的签名产物与签名记录不一致：${role}`)
    }
  }
  let validatedNativeHelpers
  if (nativeHelpers !== undefined) {
    if (!nativeHelpers || typeof nativeHelpers !== 'object') {
      throw new Error('原生辅助程序签名摘要格式无效')
    }
    validatedNativeHelpers = {}
    for (const helper of nativeEngineHelpers) {
      const digest = nativeHelpers[helper.relExe]
      if (typeof digest !== 'string' || !SHA256_TAGGED.test(digest)) {
        throw new Error(`原生辅助程序签名摘要缺失或无效：${helper.relExe}`)
      }
      validatedNativeHelpers[helper.relExe] = digest
    }
  }
  return {
    schemaVersion: 1,
    platform: 'win32-x64',
    name: app.name,
    version: app.version,
    engineBuildId,
    publisher: { subject: options.subject, thumbprint: options.thumbprint },
    sha256: digests,
    ...(validatedNativeHelpers ? { nativeHelpers: validatedNativeHelpers } : {})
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
  signBinaryWithOptions(file, options, role)
  runVerification('File', ['-Artifact', file])
  appendFileSync(join(output, journalName), `${JSON.stringify({ role, sha256: await sha256(file) })}\n`, 'utf8')
}

module.exports = {
  artifactPaths,
  assertVendorCopies,
  makeManifest,
  manifestName,
  nativeEngineHelpers,
  releaseDirectory,
  runVerification,
  sha256,
  sign,
  signingOptions,
  signingRole,
  stageAndSignEngineNativeHelpers,
  verifySignedNativeBundleManifest
}
