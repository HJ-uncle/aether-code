import { resolve } from 'path'
import { readFileSync } from 'node:fs'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { buildSync } from 'esbuild'
import { pptxPreviewPatch } from './scripts/pptx-preview-transform'

/** A single self-contained worker asset avoids unpinned shared chunk imports.
 * The runtime descriptor is compiled into main, rather than trusted from a
 * writable sidecar manifest at startup. */
function queueWorkerBundle() {
  const built = buildSync({ entryPoints: [resolve('src/main/next-turn-queue-sqlite-worker-entry.ts')], bundle: true, write: false,
    platform: 'node', format: 'cjs', target: 'node22', sourcemap: false, outfile: 'queue-storage-worker.cjs' })
  const source = built.outputFiles[0].contents
  const sha256 = createHash('sha256').update(source).digest('hex')
  const virtualId = '\0virtual:aether-queue-worker'
  return { name: 'aether-queue-worker-bundle',
    resolveId(id: string) { return id === 'virtual:aether-queue-worker' ? virtualId : undefined },
    load(id: string) { return id === virtualId ? `export const BUNDLED_QUEUE_WORKER = Object.freeze(${JSON.stringify({ relativePath: 'queue-storage-worker.cjs', sha256 })});` : undefined },
    generateBundle(this: import('rollup').PluginContext) {
      this.emitFile({ type: 'asset' as const, fileName: 'queue-storage-worker.cjs', source })
      this.emitFile({ type: 'asset' as const, fileName: 'queue-storage-worker-build.json', source: JSON.stringify({ schemaVersion: 1, relativePath: 'queue-storage-worker.cjs', sha256, selfContained: true }) + '\n' })
    }
  }
}

/** A single self-contained Electron utilityProcess asset with build-time SHA-256 pinning
 * and zero `electron` module imports so it runs cleanly inside `utilityProcess.fork()`. */
function backgroundUtilityBundle() {
  const entry = resolve('src/main/utility/background-utility.ts')
  const virtualId = '\0virtual:aether-background-utility'
  let cached: { source: Uint8Array; sha256: string } | null = null
  const compile = (): { source: Uint8Array; sha256: string } => {
    if (cached) return cached
    const built = buildSync({
      entryPoints: [entry],
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      sourcemap: false,
      outfile: 'background-utility.cjs'
    })
    const electronImport = Object.values(built.metafile?.outputs ?? {})
      .flatMap((out) => out.imports)
      .find((imp) => imp.path === 'electron' || imp.path.startsWith('electron/'))
    if (electronImport) {
      throw new Error(`Background utility bundle must not import "${electronImport.path}"`)
    }
    const source = built.outputFiles[0].contents
    const text = Buffer.from(source).toString('utf8')
    if (/require\((['"])electron(?:\/[^'"]*)?\1\)/.test(text)) {
      throw new Error('Background utility bundle must not require "electron"')
    }
    const sha256 = createHash('sha256').update(source).digest('hex')
    cached = { source, sha256 }
    return cached
  }
  return {
    name: 'aether-background-utility-bundle',
    buildStart() {
      cached = null
    },
    resolveId(id: string) {
      return id === 'virtual:aether-background-utility' ? virtualId : undefined
    },
    load(id: string) {
      if (id !== virtualId) return undefined
      const { sha256 } = compile()
      return `export const BUNDLED_BACKGROUND_UTILITY = Object.freeze(${JSON.stringify({ relativePath: 'background-utility.cjs', sha256 })});`
    },
    generateBundle(this: import('rollup').PluginContext) {
      const { source, sha256 } = compile()
      this.emitFile({ type: 'asset' as const, fileName: 'background-utility.cjs', source })
      this.emitFile({
        type: 'asset' as const,
        fileName: 'background-utility-build.json',
        source: JSON.stringify({ schemaVersion: 1, relativePath: 'background-utility.cjs', sha256, selfContained: true }) + '\n'
      })
    }
  }
}

/** Electron runs modern Chromium, so KaTeX only needs .woff2 fonts (saves ~1.5 MB of .woff/.ttf assets). */
function katexWoff2OnlyPlugin() {
  return {
    name: 'aether-katex-woff2-only',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const normalized = id.replace(/\\/g, '/')
      if (!normalized.includes('/node_modules/katex/dist/') || !normalized.endsWith('.css')) return null
      const stripped = code.replace(
        /,\s*url\([^)]*\.woff\)\s*format\(["']woff["']\)|,\s*url\([^)]*\.ttf\)\s*format\(["']truetype["']\)/g,
        ''
      )
      return stripped === code ? null : { code: stripped, map: null }
    }
  }
}

export default defineConfig({
  main: {
    define: {
      __AETHER_RELEASE_UPDATES__: JSON.stringify(process.env.AETHER_WIN_RELEASE_OUTPUT && process.env.AETHER_UPDATE_URL && process.env.AETHER_UPDATE_PUBLIC_KEY ? {
        url: process.env.AETHER_UPDATE_URL.trim(), publicKey: process.env.AETHER_UPDATE_PUBLIC_KEY.trim(),
        publisher: process.env.AETHER_WIN_SIGN_SUBJECT?.trim(),
        localCertificate: process.env.AETHER_LOCAL_UPDATE_CERT
      } : null)
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    // Both the desktop and engine verify this binary by hash; the packager excludes this exact name from signing.
    build: { rollupOptions: { output: { assetFileNames: asset =>
      asset.names.includes('repository-supervisor.exe') ? 'chunks/repository-supervisor.exe' : 'chunks/[name]-[hash][extname]' } } },
    // 主进程只有 electron 与 Node 内置模块保持外部化
    plugins: [externalizeDepsPlugin(), queueWorkerBundle(), backgroundUtilityBundle()]
  },
  preload: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    define: {
      __AETHER_APP_VERSION__: JSON.stringify((JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }).version ?? '1.2.6'),
    },
    optimizeDeps: { exclude: ['@jvmr/pptx-to-html'] },
    server: {
      port: 5180,
      strictPort: true
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      // electron-vite v5 默认将 renderer.build.minify 设为 false，显式启用 esbuild 压缩以显著减小渲染层体积。
      minify: 'esbuild',
      rollupOptions: {
        output: {
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/')
            // 防止 Rollup 把 Vite 的 __vitePreload 虚拟辅助模块放进按需 chunk（如 vendor-monaco），
            // 导致首屏入口为了复用 1 KB 辅助函数而静态预加载整个 8.5 MB Monaco chunk。
            if (normalized.includes('vite/preload-helper') || normalized.includes('commonjsHelpers')) {
              return 'vendor-react'
            }
            if (!normalized.includes('/node_modules/')) return undefined
            // 保持 ?worker / ?url 等资源入口由 Vite 原生处理，避免破坏 Worker 路径
            if (normalized.includes('?worker') || normalized.includes('?url')) return undefined
            if (normalized.includes('/node_modules/monaco-editor/')) return 'vendor-monaco'
            if (normalized.includes('/node_modules/@xterm/')) return 'vendor-xterm'
            if (normalized.includes('/node_modules/highlight.js/')) return 'vendor-highlight'
            if (normalized.includes('/node_modules/katex/')) return 'vendor-katex'
            if (normalized.includes('/node_modules/exceljs/') || normalized.includes('/node_modules/@xmldom/')) return 'vendor-excel'
            if (normalized.includes('/node_modules/pdfjs-dist/')) return 'vendor-pdf'
            if (
              normalized.includes('/node_modules/docx-preview/') ||
              normalized.includes('/node_modules/@jvmr/pptx-to-html/') ||
              normalized.includes('/node_modules/jszip/')
            ) return 'vendor-office'
            if (
              normalized.includes('/node_modules/react/') ||
              normalized.includes('/node_modules/react-dom/') ||
              normalized.includes('/node_modules/scheduler/')
            ) return 'vendor-react'
            return undefined
          }
        }
      }
    },
    plugins: [react(), pptxPreviewPatch(), katexWoff2OnlyPlugin()]
  }
})
