// Deterministic pruning rules for staged Windows x64 engine node_modules.
// Rules are shared across source-checkout and TGZ staging so both paths produce identical pruned payloads.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CODEGRAPH_EXTRA_WASMS = new Set([
  'tree-sitter-objc.wasm',
  'tree-sitter-solidity.wasm'
])

const NODE_PTY_DROP_TOP_DIRS = new Set([
  'third_party',
  'build',
  'deps',
  'src',
  'scripts'
])

const TESSERACT_JS_DROP_TOP = new Set([
  'dist',
  'docs',
  'examples',
  'scripts',
  'karma.conf.js'
])

const TYPESCRIPT_DROP_LOCALES = new Set([
  'cs',
  'de',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'pl',
  'pt-br',
  'ru',
  'tr',
  'zh-tw'
])

const GENERIC_DROP_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'docs',
  'examples',
  'example',
  'benchmark',
  'benchmarks',
  '.github',
  '.vscode'
])

const LICENSE_BASENAME_RE = /^(?:license|licence|notice|copying|thirdpartynoticetext)(?:\.[^/]+)?$/i
const SOURCE_TS_RE = /\.(?:ts|mts|cts)$/i
const DECL_TS_RE = /\.d\.(?:ts|mts|cts)$/i
const TEST_JS_RE = /\.(?:test|spec)\.(?:js|mjs|cjs)$/i
const MARKDOWN_RE = /\.(?:md|markdown)$/i

function normalizePosix(relPath) {
  return relPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
}

function splitPackageAndInner(relPosix) {
  const parts = relPosix.split('/')
  if (parts[0]?.startsWith('@') && parts.length >= 2) {
    return { pkg: `${parts[0]}/${parts[1]}`, inner: parts.slice(2).join('/') }
  }
  return { pkg: parts[0] || '', inner: parts.slice(1).join('/') }
}

function isLicenseFile(basename) {
  return LICENSE_BASENAME_RE.test(basename)
}

function dropByGenericRules(inner, isDirectory) {
  if (!inner) return false
  const parts = inner.split('/')
  const base = parts.at(-1) || ''
  if (isDirectory) {
    return parts.some(part => GENERIC_DROP_DIRS.has(part.toLowerCase()))
  }
  if (parts.slice(0, -1).some(part => GENERIC_DROP_DIRS.has(part.toLowerCase()))) return true
  if (isLicenseFile(base) || base === 'package.json') return false
  if (base.endsWith('.map') || base.endsWith('.pdb')) return true
  if (DECL_TS_RE.test(base) || SOURCE_TS_RE.test(base)) return true
  if (MARKDOWN_RE.test(base)) return true
  if (TEST_JS_RE.test(base)) return true
  return false
}

/**
 * Decide whether a file or directory inside staged `node_modules/` should be kept.
 * @param {string} relPath Relative path from `node_modules/` (e.g. `node-pty/prebuilds/win32-x64/conpty.node`).
 * @param {boolean} isDirectory Whether the entry is a directory.
 */
export function shouldKeepEngineNodeModuleEntry(relPath, isDirectory) {
  const relPosix = normalizePosix(relPath)
  if (!relPosix) return true
  const { pkg, inner } = splitPackageAndInner(relPosix)
  if (!inner) return true
  const parts = inner.split('/')
  const top = parts[0]
  const base = parts.at(-1) || ''

  // 1. node-pty: keep guarded 7 files (including typings/node-pty.d.ts) and win32-x64 runtime binaries only.
  if (pkg === 'node-pty') {
    if (inner === 'package.json' || inner === '.aether-node-pty-patch.json' || isLicenseFile(inner)) return true
    if (inner === 'typings' || inner === 'typings/node-pty.d.ts') return true
    if (top === 'typings') return false
    if (NODE_PTY_DROP_TOP_DIRS.has(top) || inner === 'binding.gyp' || MARKDOWN_RE.test(inner)) return false
    if (top === 'prebuilds') {
      if (parts.length === 1) return true
      if (parts[1] !== 'win32-x64') return false
      if (!isDirectory && base.endsWith('.pdb')) return false
      return true
    }
    if (top === 'lib') {
      if (isDirectory) return !parts.includes('__tests__')
      if (base.endsWith('.map') || TEST_JS_RE.test(base) || DECL_TS_RE.test(base)) return false
      return true
    }
    return false
  }

  // 2. @colbymchenry/codegraph-win32-x64: drop duplicate node.exe, CLI shim, and 34 redundant tree-sitter WASMs
  // while keeping vendored lib/dist/extraction/wasm/*.wasm plus the 2 non-vendored WASMs (objc, solidity).
  if (pkg === '@colbymchenry/codegraph-win32-x64') {
    if (inner === 'node.exe' || top === 'bin') return false
    if (inner.startsWith('lib/node_modules/tree-sitter-wasms/out/')) {
      if (isDirectory) return true
      if (base.endsWith('.wasm')) return CODEGRAPH_EXTRA_WASMS.has(base)
      return !dropByGenericRules(inner, false)
    }
    if (inner.startsWith('lib/dist/extraction/wasm')) return true
    if (inner === 'lib/kernel' || inner === 'lib/kernel/codegraph-kernel.node') return true
    return !dropByGenericRules(inner, isDirectory)
  }

  // 3. tesseract.js-core: drop browser-only base64 *.wasm.js bundles; keep all Node .js/.wasm cores.
  if (pkg === 'tesseract.js-core') {
    if (!isDirectory && base.endsWith('.wasm.js')) return false
    if (!isDirectory && (base.endsWith('.wasm') || base.endsWith('.js'))) return true
    return !dropByGenericRules(inner, isDirectory)
  }

  // 4. tesseract.js: drop browser UMD builds/docs/examples; keep Node src/.
  if (pkg === 'tesseract.js') {
    if (TESSERACT_JS_DROP_TOP.has(top)) return false
    return !dropByGenericRules(inner, isDirectory)
  }

  // 5. typescript: exempt lib.d.ts / lib.*.d.ts and zh-cn locale; drop unused locales and API .d.ts.
  if (pkg === 'typescript') {
    if (top === 'lib') {
      if (parts.length === 1) return true
      if (TYPESCRIPT_DROP_LOCALES.has(parts[1])) return false
      if (parts[1] === 'zh-cn') return true
      if (!isDirectory && (base === 'lib.d.ts' || (base.startsWith('lib.') && base.endsWith('.d.ts')))) return true
      if (!isDirectory && (base === 'typescript.d.ts' || base === 'tsserverlibrary.d.ts')) return false
    }
    return !dropByGenericRules(inner, isDirectory)
  }

  // 6. exceljs: drop browser dist/ bundle (Node entry excel.js loads ./lib/exceljs.nodejs.js).
  if (pkg === 'exceljs') {
    if (top === 'dist') return false
    return !dropByGenericRules(inner, isDirectory)
  }

  // 7. pdfkit: drop upstream .yarn release binary cache.
  if (pkg === 'pdfkit') {
    if (top === '.yarn') return false
    return !dropByGenericRules(inner, isDirectory)
  }

  // 8. @napi-rs/canvas-win32-x64-msvc: explicitly protect Skia native binary and icudtl.dat.
  if (pkg === '@napi-rs/canvas-win32-x64-msvc') {
    if (!isDirectory && (base === 'skia.win32-x64-msvc.node' || base === 'icudtl.dat')) return true
    return !dropByGenericRules(inner, isDirectory)
  }

  return !dropByGenericRules(inner, isDirectory)
}

export function getEnginePruneRulesHash() {
  const selfPath = fileURLToPath(import.meta.url)
  return `sha256:${createHash('sha256').update(readFileSync(selfPath)).digest('hex')}`
}
