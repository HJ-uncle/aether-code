import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DOMParser as XmlDomParser, XMLSerializer as XmlSerializer } from '@xmldom/xmldom'
import { getCachedMermaidSvg, renderMermaidSvg, resetMermaidCacheForTest } from '../mermaid-renderer'

// Vitest 默认运行在 node 环境；用项目已有的 @xmldom/xmldom 垫片验证 sanitizeSvgMarkup 与真实 Mermaid 13 纯 SVG 渲染。
function installXmlDomGlobals(): () => void {
  const prevParser = globalThis.DOMParser
  const prevSerializer = globalThis.XMLSerializer
  const prevNode = globalThis.Node

  class PatchedDomParser {
    parseFromString(markup: string, mimeType: string) {
      const doc = new XmlDomParser().parseFromString(markup, mimeType) as unknown as Document & {
        querySelector: (selector: string) => Element | null
      }
      // xmldom 文档缺少 querySelector，为 sanitizeSvgMarkup 补齐简单标签查找
      if (typeof doc.querySelector !== 'function') {
        doc.querySelector = (selector: string): Element | null => {
          const list = doc.getElementsByTagName(selector)
          return (list && list.length > 0 ? list[0] : null) as Element | null
        }
      }
      // xmldom 元素缺少 remove() 和 children，逐层补齐便于 sanitizeSvgMarkup 正常递归
      const patchTree = (node: unknown): void => {
        if (!node || typeof node !== 'object') return
        const el = node as {
          nodeType?: number
          childNodes?: ArrayLike<unknown>
          children?: unknown[]
          parentNode?: { removeChild?: (child: unknown) => void } | null
          remove?: () => void
        }
        if (el.nodeType === 1) {
          if (typeof el.remove !== 'function') {
            el.remove = () => {
              el.parentNode?.removeChild?.(el)
            }
          }
          if (!('children' in el)) {
            Object.defineProperty(el, 'children', {
              configurable: true,
              get: () => {
                const result: unknown[] = []
                const nodes = el.childNodes
                if (nodes) {
                  for (let i = 0; i < nodes.length; i += 1) {
                    const child = nodes[i] as { nodeType?: number }
                    if (child?.nodeType === 1) result.push(child)
                  }
                }
                return result
              },
            })
          }
        }
        if (el.childNodes) {
          for (let i = 0; i < el.childNodes.length; i += 1) {
            patchTree(el.childNodes[i])
          }
        }
      }
      patchTree(doc.documentElement)
      return doc
    }
  }

  Object.defineProperty(globalThis, 'DOMParser', { value: PatchedDomParser, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'XMLSerializer', { value: XmlSerializer, configurable: true, writable: true })
  if (typeof globalThis.Node === 'undefined') {
    class DummyNode {
      static readonly ELEMENT_NODE = 1
    }
    Object.defineProperty(globalThis, 'Node', { value: DummyNode, configurable: true, writable: true })
  }

  return () => {
    Object.defineProperty(globalThis, 'DOMParser', { value: prevParser, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'XMLSerializer', { value: prevSerializer, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Node', { value: prevNode, configurable: true, writable: true })
  }
}

describe('mermaid-renderer', () => {
  let restoreDom: (() => void) | null = null

  beforeAll(() => {
    restoreDom = installXmlDomGlobals()
  })

  afterAll(() => {
    restoreDom?.()
  })

  beforeEach(() => {
    resetMermaidCacheForTest()
  })

  it('renders flowchart and sequence diagrams into sanitized pure SVG with caching', async () => {
    const source = 'flowchart LR\n  Renderer --> Main --> Engine'
    const dark = await renderMermaidSvg(source, true)
    expect(dark.error).toBeNull()
    expect(dark.svg).toContain('<svg')
    expect(dark.svg).toContain('viewBox=')
    expect(dark.svg.toLowerCase()).not.toContain('<script')
    expect(dark.svg.toLowerCase()).not.toContain('<foreignobject')
    expect(dark.svg.toLowerCase()).not.toContain('javascript:')

    // 同主题应同步命中缓存，浅色主题单独缓存
    expect(getCachedMermaidSvg(source, true)).toBe(dark.svg)
    expect(getCachedMermaidSvg(source, false)).toBeNull()

    const light = await renderMermaidSvg(source, false)
    expect(light.error).toBeNull()
    expect(light.svg).toContain('<svg')
    expect(getCachedMermaidSvg(source, false)).toBe(light.svg)

    const sequence = await renderMermaidSvg('sequenceDiagram\n  Alice->>Bob: Hello', true)
    expect(sequence.error).toBeNull()
    expect(sequence.svg).toContain('<svg')
  })

  it('returns a readable error instead of throwing on invalid Mermaid syntax', async () => {
    const outcome = await renderMermaidSvg('flowchart LR\n  A --> --> -->', true)
    expect(outcome.svg).toBe('')
    expect(outcome.error).toBeTruthy()
  })

  it('rejects empty or oversized sources safely', async () => {
    const empty = await renderMermaidSvg('   ', true)
    expect(empty.svg).toBe('')
    expect(empty.error).toBeTruthy()

    const huge = await renderMermaidSvg(`flowchart LR\n${'A --> B\n'.repeat(10_000)}`, true)
    expect(huge.svg).toBe('')
    expect(huge.error).toContain('64 KB')
  })
})
