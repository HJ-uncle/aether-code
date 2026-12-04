import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

const canvas = '@napi-rs/canvas', binding = '@napi-rs/canvas-win32-x64-msvc'
const nativeFile = 'skia.win32-x64-msvc.node'
const decoderDir = 'dist/core/image-generation'

/** Static by design: an archive's manifest, JS entry, and DLL are data, never code to run during image checks. */
export function assertWindowsImageRuntimeFiles(root) {
  root = realpathSync(root)
  const directory = lstatSync(join(root, decoderDir), { throwIfNoEntry: false })
  if (!directory) return false // Older engines have no direct image generation feature.
  const fail = reason => { throw new Error('引擎包的图像解码组件不完整：' + reason) }
  if (!directory.isDirectory() || directory.isSymbolicLink()) fail(decoderDir)
  const file = (name, maxBytes = Infinity) => {
    const path = join(root, name), stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size === 0 || stat.size > maxBytes) fail(name)
    const resolved = relative(root, realpathSync(path))
    if (resolved === '..' || resolved.startsWith('..' + sep) || isAbsolute(resolved)) fail(name)
    return path
  }
  const readMeta = name => {
    const path = file(`node_modules/${name}/package.json`, 128 * 1024)
    try { return JSON.parse(readFileSync(path, 'utf8')) } catch { fail(`${name}/package.json`) }
  }
  file(`${decoderDir}/verified-output.js`)
  const wrapper = readMeta(canvas), native = readMeta(binding)
  if (wrapper?.name !== canvas || wrapper.main !== 'index.js' || native?.name !== binding ||
      typeof wrapper.version !== 'string' || !wrapper.version || wrapper.version !== native.version ||
      wrapper.optionalDependencies?.[binding] !== native.version || native.main !== nativeFile) {
    fail('canvas 和 Windows x64 binding 必须是匹配的版本及入口')
  }
  for (const part of ['index.js', 'js-binding.js', 'load-image.js', 'geometry.js']) file(`node_modules/${canvas}/${part}`)
  // Only bounded header reads: an ARM DLL or a text file with a .node suffix cannot stand in for the x64 native module.
  const binary = openSync(file(`node_modules/${binding}/${nativeFile}`), 'r')
  try {
    const dos = Buffer.alloc(64), pe = Buffer.alloc(6)
    if (readSync(binary, dos, 0, dos.length, 0) !== dos.length || dos.readUInt16LE() !== 0x5a4d) fail(nativeFile)
    const offset = dos.readUInt32LE(60)
    if (offset < dos.length || readSync(binary, pe, 0, pe.length, offset) !== pe.length ||
        pe.readUInt32LE() !== 0x4550 || pe.readUInt16LE(4) !== 0x8664) fail('需要 Windows x64 的 ' + nativeFile)
  } finally { closeSync(binary) }
  return true
}
