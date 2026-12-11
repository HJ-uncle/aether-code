/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cleanupMacEngineRuntime,
  stageMacEngineRuntime,
  verifyMacPackagedEngine
} from './macos-engine-runtime.mjs'

const appRoot = fileURLToPath(new URL('../', import.meta.url))
const platform = `${process.platform}-${process.arch}`
const engineEnvKeys = new Set([
  'AETHER_ENGINE_SOURCE',
  'AETHER_ENGINE_SOURCE_DIR',
  'AETHER_ENGINE_DIST_MODE',
  'AETHER_ENGINE_TGZ',
  'AETHER_SKIP_BUILD_FRESHNESS_CHECK'
])
const fileInfo = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false })

function requireNewArtifact(file, before) {
  const after = fileInfo(file)
  if (
    !after?.isFile() ||
    after.size === 0n ||
    (before &&
      after.size === before.size &&
      after.ino === before.ino &&
      after.mtimeNs === before.mtimeNs &&
      after.ctimeNs === before.ctimeNs)
  ) {
    throw new Error(`本次构建未生成新的产物：${file}`)
  }
  return after
}

function run(binary, args, cwd, env) {
  const result = spawnSync(binary, args, { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(
      `${binary} ${args.join(' ')} 失败（${result.signal ?? `退出码 ${result.status}`}）`
    )
}

function findAppBundle(output, arch) {
  const candidates = []
  const pending = [output]
  while (pending.length) {
    const directory = pending.pop()
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && entry.name.endsWith('.app')) candidates.push(path)
      else if (entry.isDirectory()) pending.push(path)
    }
  }
  const matching = candidates.filter((path) => path.includes(`mac-${arch}`))
  if (matching.length !== 1)
    throw new Error(`无法唯一定位本次 macOS ${arch} 应用包：${matching.join(', ') || output}`)
  return matching[0]
}

async function buildMacFull() {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
    throw new Error('请在 macOS x64 或 arm64 构建机上执行此命令')
  }
  const npmCli = process.env.npm_execpath
  if (!npmCli) throw new Error('请运行 npm run build:mac:full')

  const engineSource = resolve(
    appRoot,
    process.env.AETHER_ENGINE_SOURCE || process.env.AETHER_ENGINE_SOURCE_DIR || '../ai-agent-engine'
  )
  const engineRoot = realpathSync(engineSource)
  const enginePackage = JSON.parse(readFileSync(join(engineRoot, 'package.json'), 'utf8'))
  if (enginePackage.name !== 'aether-engine' || !enginePackage.scripts?.['build:sdk']) {
    throw new Error(`引擎源码目录无效或缺少 build:sdk：${engineRoot}`)
  }
  const appPackage = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'))
  const output = join(appRoot, 'dist')
  const dmg = join(output, `${appPackage.name}-${appPackage.version}.dmg`)
  const oldDmg = fileInfo(dmg)
  const buildEnv = { ...process.env }
  for (const key of engineEnvKeys) delete buildEnv[key]
  buildEnv.AETHER_ENGINE_SOURCE_DIR = engineRoot

  console.log('[build:mac:full] 构建桌面端')
  run(process.execPath, [npmCli, 'run', 'build'], appRoot, buildEnv)

  console.log(`[build:mac:full] 构建 ${platform} 引擎运行时`)
  const engineBuildEnv = {
    ...buildEnv,
    AETHER_ENGINE_DIST_MODE: 'bundle',
    NODE_OPTIONS: [buildEnv.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' ')
  }
  run(process.execPath, [npmCli, 'run', 'build:sdk'], engineRoot, engineBuildEnv)
  const engineBin = join(engineRoot, 'sdk-package', 'bin')
  let staged
  try {
    staged = stageMacEngineRuntime({
      appRoot,
      engineBin,
      platform,
      nodeBinary: process.execPath
    })

    console.log(`[build:mac:full] 打包 macOS ${process.arch} 完整客户端`)
    run(
      process.execPath,
      [
        join(appRoot, 'node_modules/electron-builder/cli.js'),
        '--mac',
        `--${process.arch}`,
        '--publish',
        'never'
      ],
      appRoot,
      buildEnv
    )

    requireNewArtifact(dmg, oldDmg)
    const appBundle = findAppBundle(output, process.arch)
    const packaged = verifyMacPackagedEngine(join(appBundle, 'Contents', 'Resources'), platform, {
      expectedBuildId: staged.manifest.buildId,
      verifyFiles: false
    })
    if (packaged.buildId !== staged.manifest.buildId)
      throw new Error('DMG 对应的应用包未包含本次构建的 macOS 引擎')
    console.log(
      `[build:mac:full] 打包完成（${packaged.buildId}）\n  安装包：${dmg}\n  引擎：${platform} (${packaged.engineVersion})`
    )
  } finally {
    if (staged) cleanupMacEngineRuntime(appRoot, platform)
  }
}

try {
  await buildMacFull()
} catch (error) {
  console.error(`[build:mac:full] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
