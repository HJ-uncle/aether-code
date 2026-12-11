/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

const fail = (message) => {
  throw new Error(`[macos-engine] ${message}`)
}
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const sha256 = (file) => `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`
const macPlatform = (platform, arch) => {
  if (platform !== 'darwin' || !['arm64', 'x64'].includes(arch))
    fail('macOS x64 或 arm64 构建机是必需的')
  return `darwin-${arch}`
}

function assertOwnedPath(root, path) {
  const suffix = relative(root, path)
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix))
    fail(`unsafe output path: ${path}`)
  let current = root
  for (const part of suffix.split(sep)) {
    current = join(current, part)
    if (existsSync(current) && lstatSync(current).isSymbolicLink())
      fail(`staging path is a link: ${current}`)
  }
}

function copyTree(source, destination) {
  const stat = lstatSync(source)
  if (stat.isSymbolicLink()) fail(`symlinks are not packaged: ${source}`)
  if (stat.isDirectory()) {
    mkdirSync(destination, { recursive: true })
    for (const entry of readdirSync(source, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (entry.name === '.git' || entry.name === '.env' || entry.name.startsWith('.env.')) continue
      copyTree(join(source, entry.name), join(destination, entry.name))
    }
    return
  }
  if (!stat.isFile()) fail(`unsupported engine file: ${source}`)
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
  chmodSync(destination, stat.mode & 0o777)
}

function inventory(root) {
  const files = []
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const file = join(directory, entry.name)
      const stat = lstatSync(file)
      if (stat.isSymbolicLink()) fail(`symlinks are not packaged: ${file}`)
      if (stat.isDirectory()) walk(file)
      else if (stat.isFile()) {
        files.push({
          path: relative(root, file).split(sep).join('/'),
          bytes: stat.size,
          sha256: sha256(file)
        })
      } else fail(`unsupported engine file: ${file}`)
    }
  }
  walk(root)
  return files
}

function inspectNode(nodePath, platform) {
  const result = spawnSync(
    nodePath,
    [
      '-p',
      'JSON.stringify({node:process.versions.node,platform:process.platform,arch:process.arch})'
    ],
    {
      encoding: 'utf8',
      timeout: 15_000
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0) fail(`无法启动随包 Node.js：${result.stderr || result.stdout}`)
  const node = JSON.parse(result.stdout.trim())
  const major = Number(node.node.split('.')[0])
  if (`${node.platform}-${node.arch}` !== platform || major < 18)
    fail(`随包 Node.js 与引擎目标不匹配：${JSON.stringify(node)}`)
  return node
}

function verifyRequiredFiles(engineRoot, platform, manifest) {
  const required = [
    'dist/main.js',
    'dist/terminal/workspace-shell.mjs',
    'dist/runtime/build-manifest.json',
    'dist/runtime/bundle-manifest.json',
    'node_modules/node-pty/package.json',
    'node_modules/node-pty/.aether-node-pty-patch.json',
    `node_modules/node-pty/prebuilds/${platform}/pty.node`,
    'node_modules/typescript/package.json',
    'SKILLs/skills.config.json',
    'runtime/node'
  ]
  for (const path of required) {
    const stat = lstatSync(join(engineRoot, path), { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size === 0)
      fail(`引擎运行包缺少必需文件：${path}`)
  }
  if (
    manifest.platform !== platform ||
    !/^sha256:[a-f0-9]{64}$/.test(manifest.buildId ?? '') ||
    typeof manifest.engineVersion !== 'string' ||
    typeof manifest.node?.node !== 'string'
  ) {
    fail('引擎 staging 清单无效')
  }
  const build = json(join(engineRoot, 'dist/runtime/build-manifest.json'))
  const bundle = json(join(engineRoot, 'dist/runtime/bundle-manifest.json'))
  if (
    build.buildId !== manifest.buildId ||
    build.version !== manifest.engineVersion ||
    build.protocolVersion !== 1 ||
    bundle.schemaVersion !== 1 ||
    bundle.format !== 'bundle' ||
    bundle.buildId !== build.buildId ||
    bundle.engineVersion !== build.version
  ) {
    fail('引擎 bundle 清单与 staging 清单不一致')
  }
}

export function writeMacEngineStageManifest(engineRoot, platform, node) {
  const build = json(join(engineRoot, 'dist/runtime/build-manifest.json'))
  const enginePackage = json(join(engineRoot, 'package.json'))
  const bundle = json(join(engineRoot, 'dist/runtime/bundle-manifest.json'))
  if (
    enginePackage.name !== 'aether-engine' ||
    enginePackage.version !== build.version ||
    bundle.buildId !== build.buildId ||
    bundle.engineVersion !== build.version
  ) {
    fail('引擎包、构建清单和 bundle 清单不匹配')
  }
  const manifest = {
    schemaVersion: 1,
    platform,
    buildId: build.buildId,
    engineVersion: build.version,
    node,
    files: inventory(engineRoot)
  }
  writeFileSync(join(engineRoot, 'stage-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  verifyRequiredFiles(engineRoot, platform, manifest)
  return manifest
}

export function verifyMacPackagedEngine(
  resourcesPath,
  platform,
  { expectedBuildId, verifyFiles = true } = {}
) {
  const engineRoot = join(resourcesPath, 'engine', platform)
  const manifestPath = join(engineRoot, 'stage-manifest.json')
  const stat = lstatSync(manifestPath, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink()) fail(`安装包缺少内置引擎清单：${manifestPath}`)
  const manifest = json(manifestPath)
  if (
    manifest.schemaVersion !== 1 ||
    manifest.platform !== platform ||
    (expectedBuildId && manifest.buildId !== expectedBuildId) ||
    !Array.isArray(manifest.files)
  ) {
    fail('安装包内的引擎清单与本次构建不一致')
  }
  verifyRequiredFiles(engineRoot, platform, manifest)

  if (verifyFiles) {
    const expected = new Map()
    for (const file of manifest.files) {
      if (
        typeof file.path !== 'string' ||
        !file.path ||
        file.path.split('/').includes('..') ||
        isAbsolute(file.path) ||
        !Number.isSafeInteger(file.bytes) ||
        file.bytes < 0 ||
        !/^sha256:[a-f0-9]{64}$/.test(file.sha256 ?? '') ||
        expected.has(file.path)
      ) {
        fail('引擎 staging 清单包含无效文件项')
      }
      expected.set(file.path, file)
    }
    const actual = inventory(engineRoot).filter((file) => file.path !== 'stage-manifest.json')
    if (actual.length !== expected.size) fail('安装包内引擎文件数量与 staging 清单不一致')
    for (const file of actual) {
      const item = expected.get(file.path)
      if (!item || item.bytes !== file.bytes || item.sha256 !== file.sha256) {
        fail(`安装包内的引擎文件与 staging 清单不一致：${file.path}`)
      }
    }
  }
  const nodePath = join(engineRoot, 'runtime', 'node')
  if (
    (lstatSync(nodePath).mode & 0o111) === 0 ||
    JSON.stringify(inspectNode(nodePath, platform)) !== JSON.stringify(manifest.node)
  ) {
    fail('安装包内的 Node.js 与 staging 清单不一致')
  }
  return manifest
}

export function stageMacEngineRuntime({ appRoot, engineBin, platform, nodeBinary }) {
  const targetPlatform = macPlatform(...platform.split('-'))
  const root = realpathSync(appRoot)
  const source = realpathSync(engineBin)
  if (!lstatSync(source).isDirectory()) fail(`引擎 SDK 运行目录不存在：${source}`)
  const stageParent = join(root, '.e2e-tmp', 'macos-engine-runtime')
  const resourcesRoot = join(root, 'resources')
  const targetParent = join(resourcesRoot, 'engine')
  const target = join(targetParent, targetPlatform)
  for (const path of [stageParent, resourcesRoot, targetParent, target]) assertOwnedPath(root, path)
  mkdirSync(stageParent, { recursive: true })
  mkdirSync(targetParent, { recursive: true })

  const stageDir = mkdtempSync(join(stageParent, `${targetPlatform}-`))
  try {
    copyTree(source, stageDir)
    const runtimeDir = join(stageDir, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const stagedNode = join(runtimeDir, 'node')
    copyFileSync(realpathSync(nodeBinary), stagedNode)
    chmodSync(stagedNode, 0o755)
    const node = inspectNode(stagedNode, targetPlatform)
    const manifest = writeMacEngineStageManifest(stageDir, targetPlatform, node)
    if (existsSync(target)) {
      assertOwnedPath(root, target)
      rmSync(target, { recursive: true, force: true })
    }
    renameSync(stageDir, target)
    return { target, manifest }
  } catch (error) {
    if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true })
    throw error
  }
}

export function cleanupMacEngineRuntime(appRoot, platform) {
  const root = realpathSync(appRoot)
  const target = join(root, 'resources', 'engine', macPlatform(...platform.split('-')))
  const stageParent = join(root, '.e2e-tmp', 'macos-engine-runtime')
  assertOwnedPath(root, target)
  assertOwnedPath(root, stageParent)
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  if (existsSync(stageParent) && readdirSync(stageParent).length === 0) rmdirSync(stageParent)
}
