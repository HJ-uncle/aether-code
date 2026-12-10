import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = fileURLToPath(new URL('../', import.meta.url))
const platform = 'win32-x64'
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const fileInfo = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const engineEnvKeys = new Set([
  'AETHER_ENGINE_SOURCE',
  'AETHER_ENGINE_SOURCE_DIR',
  'AETHER_ENGINE_DIST_MODE',
  'AETHER_ENGINE_TGZ',
  'AETHER_SKIP_BUILD_FRESHNESS_CHECK'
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

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return `sha256:${hash.digest('hex')}`
}

function runNpm(npmCli, cwd, env, ...args) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(' ')} 失败（${result.signal ?? `退出码 ${result.status}`}）`)
  }
}

async function buildWindowsFull() {
  if (`${process.platform}-${process.arch}` !== platform) throw new Error('请在 Windows 上使用 x64 Node.js 执行此命令')
  const npmCli = process.env.npm_execpath
  if (!npmCli) throw new Error('请运行 npm run build:win:full')

  const engineSource = resolve(appRoot, process.env.AETHER_ENGINE_SOURCE || '../ai-agent-engine')
  const engineRoot = realpathSync(engineSource)
  const engine = readJson(join(engineRoot, 'package.json'))
  if (!engine.scripts?.['build:cdn'] || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/.test(engine.version ?? '')) {
    throw new Error(`引擎源码目录缺少有效的版本号或 build:cdn 命令：${engineRoot}`)
  }
  const app = readJson(join(appRoot, 'package.json'))
  const output = join(appRoot, 'dist')
  const installer = join(output, `${app.name}-${app.version}-setup.exe`)
  const exe = join(output, 'win-unpacked', `${app.name}.exe`)
  const release = join(engineRoot, 'release')
  const tgz = join(release, `agent-engine-${engine.version}-${platform}.tgz`)
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !engineEnvKeys.has(key.toUpperCase()))),
    AETHER_ENGINE_DIST_MODE: 'bundle'
  }

  console.log(`[build:win:full] 从 ${engineRoot} 构建引擎归档`)
  const oldTgz = fileInfo(tgz)
  runNpm(npmCli, engineRoot, env, 'run', 'build:cdn')
  const tgzInfo = requireNewArtifact(tgz, oldTgz)
  const runtime = join(engineRoot, 'dist-bundle', 'runtime')
  const build = readJson(join(runtime, 'build-manifest.json'))
  const bundleFile = join(runtime, 'bundle-manifest.json')
  const bundle = readJson(bundleFile)
  if (!/^sha256:[a-f0-9]{64}$/.test(build.buildId ?? '') || build.version !== engine.version || build.protocolVersion !== 1 ||
      bundle.schemaVersion !== 1 || bundle.format !== 'bundle' || bundle.buildId !== build.buildId || bundle.engineVersion !== engine.version) {
    throw new Error('引擎 bundle 清单与本次构建不一致')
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
  runNpm(npmCli, appRoot, { ...env, AETHER_ENGINE_TGZ: tgz, AETHER_ENGINE_SOURCE_DIR: engineRoot },
    'run', 'build:win', '--', '--x64', '--publish', 'never')
  requireNewArtifact(installer, oldInstaller)
  if (!fileInfo(exe)?.isFile()) throw new Error(`缺少解包后的客户端：${exe}`)

  const manifestPath = join('resources', 'engine', platform, 'engine-bundle.json')
  const packaged = readJson(join(output, 'win-unpacked', manifestPath))
  const staged = readJson(join(appRoot, manifestPath))
  if (packaged.distFormat !== 'bundle' || packaged.buildId !== build.buildId ||
      packaged.bundleManifestSha256 !== bundleManifestSha256 || !packaged.archiveSha256 || packaged.archiveSha256 !== staged.archiveSha256) {
    throw new Error('安装包内的引擎与本次构建的引擎归档不一致')
  }

  console.log(`[build:win:full] 打包完成（${build.buildId}）\n  安装包：${installer}\n  引擎归档：${tgz}`)
}

try {
  await buildWindowsFull()
} catch (error) {
  console.error(`[build:win:full] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
