import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import windowsRelease from './sign-windows-release.cjs'

const {
  artifactPaths,
  assertVendorCopies,
  makeManifest,
  manifestName,
  runVerification,
  sha256,
  signingOptions,
  stageAndSignEngineNativeHelpers,
  verifySignedNativeBundleManifest
} = windowsRelease

const appRoot = fileURLToPath(new URL('../', import.meta.url))
const platform = 'win32-x64'
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const fileInfo = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const engineEnvKeys = new Set([
  'AETHER_ENGINE_SOURCE',
  'AETHER_ENGINE_SOURCE_DIR',
  'AETHER_ENGINE_DIST_MODE',
  'AETHER_ENGINE_TGZ',
  'AETHER_SKIP_BUILD_FRESHNESS_CHECK',
  'AETHER_SIGNED_NATIVE_ASSETS_DIR',
  'AETHER_REQUIRE_SIGNED_NATIVE_HELPERS'
])

function requireNewArtifact(file, before) {
  const after = fileInfo(file)
  if (!after?.isFile() || after.size === 0n || (before &&
      after.size === before.size && after.ino === before.ino &&
      after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs)) {
    throw new Error(`本次构建未生成新的产物：${file}`)
  }
  return after
}

function runNpm(npmCli, cwd, env, ...args) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(' ')} 失败（${result.signal ?? `退出码 ${result.status}`}）`)
  }
}

function createReleaseOutput() {
  const dist = join(appRoot, 'dist')
  mkdirSync(dist, { recursive: true })
  if (!fileInfo(dist)?.isDirectory() || relative(dist, realpathSync(dist))) {
    throw new Error('Windows 发行要求 dist 是仓库中真实的目录，不能是链接')
  }
  return mkdtempSync(join(dist, 'win-release-'))
}

async function buildWindowsFull(releaseMode) {
  if (`${process.platform}-${process.arch}` !== platform) throw new Error('请在 Windows 上使用 x64 Node.js 执行此命令')
  const npmCli = process.env.npm_execpath
  if (!npmCli) throw new Error('请使用对应的 npm 打包入口')

  if (!localMode && process.env.AETHER_LOCAL_UPDATE_CERT) throw new Error('本机更新证书只用于 build:win:local')
  const signOptions = releaseMode ? signingOptions() : null
  if (signOptions) runVerification('Preflight')
  const output = signOptions ? createReleaseOutput() : join(appRoot, 'dist')

  const engineSource = resolve(appRoot, process.env.AETHER_ENGINE_SOURCE || '../ai-agent-engine')
  const engineRoot = realpathSync(engineSource)
  const engine = readJson(join(engineRoot, 'package.json'))
  if (!engine.scripts?.['build:cdn'] || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/.test(engine.version ?? '')) {
    throw new Error(`引擎源码目录缺少有效的版本号或 build:cdn 命令：${engineRoot}`)
  }
  const app = readJson(join(appRoot, 'package.json'))
  const paths = signOptions ? artifactPaths(app) : {
    installer: `${app.name}-${app.version}-setup.exe`,
    application: join('win-unpacked', `${app.name}.exe`)
  }
  const installer = join(output, paths.installer)
  const exe = join(output, paths.application)
  const release = join(engineRoot, 'release')
  const tgz = join(release, `agent-engine-${engine.version}-${platform}.tgz`)
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !engineEnvKeys.has(key.toUpperCase()))),
    AETHER_ENGINE_DIST_MODE: 'bundle'
  }

  console.log(`[build:win:full] 从 ${engineRoot} 构建引擎归档`)
  const oldTgz = fileInfo(tgz)
  let signedNativeStagingDir = ''
  let signedNativeManifest = null
  let verifiedNativeHelperDigests
  try {
    const engineBuildEnv = { ...env }
    if (signOptions) {
      signedNativeStagingDir = mkdtempSync(join(output, '.signed-native-'))
      console.log(`[release:win:x64] 正在对引擎原生辅助程序执行前置代码签名并生成 SHA-256`)
      signedNativeManifest = await stageAndSignEngineNativeHelpers(engineRoot, signedNativeStagingDir, signOptions)
      engineBuildEnv.AETHER_SIGNED_NATIVE_ASSETS_DIR = signedNativeStagingDir
    }
    runNpm(npmCli, engineRoot, engineBuildEnv, 'run', 'build:cdn')
  } finally {
    if (signedNativeStagingDir) {
      try {
        rmSync(signedNativeStagingDir, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[release:win:x64] 清理临时签名目录失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const tgzInfo = requireNewArtifact(tgz, oldTgz)
  const runtime = join(engineRoot, 'dist-bundle', 'runtime')
  const build = readJson(join(runtime, 'build-manifest.json'))
  const bundleFile = join(runtime, 'bundle-manifest.json')
  const bundle = readJson(bundleFile)
  if (!/^sha256:[a-f0-9]{64}$/.test(build.buildId ?? '') || build.version !== engine.version || build.protocolVersion !== 1 ||
      bundle.schemaVersion !== 1 || bundle.format !== 'bundle' || bundle.buildId !== build.buildId || bundle.engineVersion !== engine.version) {
    throw new Error('引擎 bundle 清单与本次构建不一致')
  }
  if (signOptions) {
    verifiedNativeHelperDigests = verifySignedNativeBundleManifest(bundle, signedNativeManifest, signOptions)
  }
  const index = readJson(join(release, 'versions.json'))
  const artifact = index.versions?.find((entry) => entry.version === engine.version)?.platforms?.[platform]
  if (artifact?.format !== 'bundle' || artifact.buildId !== build.buildId || artifact.size !== Number(tgzInfo.size) ||
      artifact.sha256 !== await sha256(tgz)) {
    throw new Error(`引擎归档与发布清单不一致：${tgz}`)
  }
  const bundleManifestSha256 = await sha256(bundleFile)

  console.log(`[build:win:full] 使用 ${tgz} 构建 Windows x64 安装包`)
  const oldInstaller = fileInfo(installer)
  const appEnv = { ...env, AETHER_ENGINE_TGZ: tgz, AETHER_ENGINE_SOURCE_DIR: engineRoot }
  if (signOptions) {
    appEnv.AETHER_WIN_RELEASE_OUTPUT = output
    appEnv.AETHER_REQUIRE_SIGNED_NATIVE_HELPERS = '1'
  }
  if (localMode) {
    const { buildConfig } = await import('./update-lab/local-feed.mjs')
    Object.assign(appEnv, await buildConfig())
  }
  runNpm(npmCli, appRoot, appEnv, 'run', 'build:win', '--', '--x64', '--publish', 'never',
    ...(signOptions ? ['--config', './scripts/electron-builder.win-release.cjs'] : []))
  requireNewArtifact(installer, oldInstaller)
  if (!fileInfo(exe)?.isFile()) throw new Error(`缺少解包后的客户端：${exe}`)

  const manifestPath = join('resources', 'engine', platform, 'engine-bundle.json')
  const packaged = readJson(join(output, 'win-unpacked', manifestPath))
  const staged = readJson(join(appRoot, manifestPath))
  if (packaged.distFormat !== 'bundle' || packaged.buildId !== build.buildId ||
      packaged.bundleManifestSha256 !== bundleManifestSha256 || !packaged.archiveSha256 || packaged.archiveSha256 !== staged.archiveSha256) {
    throw new Error('安装包内的引擎与本次构建的引擎归档不一致')
  }

  if (signOptions) {
    await assertVendorCopies(output)
    const manifest = await makeManifest(app, output, signOptions, build.buildId, verifiedNativeHelperDigests)
    if (localMode) {
      manifest.localFeed = {
        url: appEnv.AETHER_UPDATE_URL,
        publicKey: appEnv.AETHER_UPDATE_PUBLIC_KEY,
        cert: appEnv.AETHER_LOCAL_UPDATE_CERT
      }
    }
    const pending = join(output, `.${manifestName}.pending`)
    writeFileSync(pending, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
    runVerification('Candidate', ['-Manifest', pending])
    const manifestFile = join(output, manifestName)
    const manifestSha256 = await sha256(pending)
    renameSync(pending, manifestFile)
    console.log(`[release:win:x64] 候选包通过构建端验签，装机与 360 验收后方可分发\n  安装包：${installer}\n  安装包 SHA-256：${manifest.sha256.installer}\n  签名清单：${manifestFile}\n  清单 SHA-256：${manifestSha256}`)
  } else {
    console.log(`[build:win:full] 打包完成（${build.buildId}）\n  安装包：${installer}\n  引擎归档：${tgz}`)
  }
}

const args = process.argv.slice(2)
const localMode = args.length === 1 && args[0] === '--local'
const releaseMode = localMode || (args.length === 1 && args[0] === '--release')
try {
  if (args.length && !releaseMode) throw new Error('未知的 Windows 打包参数')
  await buildWindowsFull(releaseMode)
} catch (error) {
  console.error(`[${releaseMode ? 'release:win:x64' : 'build:win:full'}] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
