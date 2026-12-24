import { sanitizeSvgMarkup } from './inline-code-preview-utils'

export interface MermaidRenderOutcome {
  svg: string
  error: string | null
}

const MAX_MERMAID_SOURCE_LENGTH = 65_536
const MERMAID_CACHE_LIMIT = 64

type MermaidModule = typeof import('mermaid')

let mermaidLoadPromise: Promise<MermaidModule> | null = null
let renderQueue: Promise<void> = Promise.resolve()
let renderSeq = 0
const svgCache = new Map<string, string>()

function cacheKey(code: string, dark: boolean): string {
  return `${dark ? 'dark' : 'light'}\0${code}`
}

function readCache(key: string): string | undefined {
  const hit = svgCache.get(key)
  if (hit === undefined) return undefined
  svgCache.delete(key)
  svgCache.set(key, hit)
  return hit
}

function writeCache(key: string, svg: string): void {
  svgCache.delete(key)
  svgCache.set(key, svg)
  if (svgCache.size > MERMAID_CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
}

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = import('mermaid').catch(error => {
      mermaidLoadPromise = null
      throw error
    })
  }
  return mermaidLoadPromise
}

function formatMermaidError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const firstLine = raw.split(/\r?\n/).map(line => line.trim()).find(Boolean)
  return firstLine || 'Mermaid 语法无法解析'
}

/**
 * 同步命中已渲染的 Mermaid 纯 SVG 缓存，切换主题或滚动回看历史时零闪烁。
 */
export function getCachedMermaidSvg(code: string, dark: boolean): string | null {
  const trimmed = code.trim()
  if (!trimmed || trimmed.length > MAX_MERMAID_SOURCE_LENGTH) return null
  return readCache(cacheKey(trimmed, dark)) ?? null
}

/**
 * 串行懒加载并渲染 Mermaid 为纯 SVG（Mermaid v13 原生无 foreignObject，并强制二次经过 sanitizeSvgMarkup 白名单清洗）。
 */
export function renderMermaidSvg(code: string, dark: boolean): Promise<MermaidRenderOutcome> {
  const trimmed = code.trim()
  if (!trimmed) {
    return Promise.resolve({ svg: '', error: 'Mermaid 内容为空' })
  }
  if (trimmed.length > MAX_MERMAID_SOURCE_LENGTH) {
    return Promise.resolve({ svg: '', error: 'Mermaid 源码超过长度上限（64 KB），已跳过自动渲染' })
  }
  const key = cacheKey(trimmed, dark)
  const cached = readCache(key)
  if (cached !== undefined) {
    return Promise.resolve({ svg: cached, error: null })
  }

  const task = renderQueue.then(async (): Promise<MermaidRenderOutcome> => {
    const hitAfterQueue = readCache(key)
    if (hitAfterQueue !== undefined) {
      return { svg: hitAfterQueue, error: null }
    }
    try {
      const mod = await loadMermaid()
      const api = mod.default ?? mod
      const id = `aether-mermaid-${++renderSeq}`
      const result = await api.render(id, trimmed, {
        config: {
          theme: dark ? 'dark' : 'default',
          securityLevel: 'strict',
          suppressErrorRendering: true,
        },
      })
      const sanitized = sanitizeSvgMarkup(result.svg)
      if (!sanitized) {
        return { svg: '', error: 'Mermaid 生成的 SVG 无法通过安全清洗' }
      }
      writeCache(key, sanitized)
      return { svg: sanitized, error: null }
    } catch (error) {
      return { svg: '', error: formatMermaidError(error) }
    }
  })

  // 队列本身吞掉异常，避免单张坏图阻断后续图表渲染。
  renderQueue = task.then(() => undefined, () => undefined)
  return task
}

/** 仅用于测试重置缓存。 */
export function resetMermaidCacheForTest(): void {
  svgCache.clear()
}
