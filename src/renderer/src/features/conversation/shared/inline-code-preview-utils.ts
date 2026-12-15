export type InlinePreviewKind = 'svg' | 'html'

const FULL_HTML_DOC_RE = /^\s*(?:<!doctype\s+html\b|<html[\s>])/i
const HTML_CLOSING_RE = /<\/html\s*>/i
const SVG_OPEN_RE = /<svg[\s>]/i

/**
 * O(1) prefix/tag check executed during Markdown rendering so ordinary code
 * blocks and HTML snippets pay negligible overhead and stay on the fast path.
 */
export function detectInlinePreviewKind(lang: string | undefined, code: string): InlinePreviewKind | null {
  const normalized = (lang ?? '').trim().toLowerCase()
  if (normalized === 'svg') {
    const trimmed = code.trim()
    return !trimmed || SVG_OPEN_RE.test(trimmed) ? 'svg' : null
  }
  if (normalized === 'html' || normalized === 'htm') {
    return FULL_HTML_DOC_RE.test(code) ? 'html' : null
  }
  return null
}

/** Used to avoid rebuilding sandbox iframes on every streaming chunk before </html> arrives. */
export function isHtmlPreviewComplete(code: string): boolean {
  return HTML_CLOSING_RE.test(code)
}

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textPath',
  'linearGradient', 'radialGradient', 'stop', 'pattern', 'mask', 'clipPath', 'marker',
  'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite',
  'feConvolveMatrix', 'feDiffuseLighting', 'feDisplacementMap', 'feDropShadow',
  'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
  'feImage', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset',
  'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence',
  'style',
])

const BLOCKED_ATTR_VALUE_RE = /(?:javascript|vbscript|data)\s*:/i

function isSafeSvgAttribute(name: string, value: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith('on') || lower.startsWith('data-')) return false
  if (lower === 'href' || lower === 'xlink:href') {
    const trimmed = value.trim()
    return trimmed.startsWith('#')
  }
  if (BLOCKED_ATTR_VALUE_RE.test(value)) return false
  return true
}

/**
 * Sanitize inline SVG markup using the browser's DOMParser with a strict tag
 * and attribute allowlist (zero third-party bundle cost). Preserves id / url(#id)
 * references required by gradients, markers and clip-paths, and normalizes
 * width/height into a responsive viewBox when needed.
 */
export function sanitizeSvgMarkup(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || typeof DOMParser === 'undefined') return ''
  const doc = new DOMParser().parseFromString(trimmed, 'image/svg+xml')
  const svg = doc.querySelector('svg')
  if (!svg || doc.querySelector('parsererror')) return ''

  const walk = (node: Element): void => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName
      if (!ALLOWED_SVG_TAGS.has(tag)) {
        child.remove()
        continue
      }
      if (tag === 'style' && /@import|expression\s*\(|javascript\s*:/i.test(child.textContent ?? '')) {
        child.remove()
        continue
      }
      walk(child)
    }
    for (const attr of Array.from(node.attributes)) {
      if (!isSafeSvgAttribute(attr.name, attr.value)) {
        node.removeAttribute(attr.name)
      }
    }
  }

  walk(svg)

  if (!svg.getAttribute('viewBox')) {
    const w = parseFloat(svg.getAttribute('width') ?? '')
    const h = parseFloat(svg.getAttribute('height') ?? '')
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`)
    }
  }
  svg.removeAttribute('width')
  svg.removeAttribute('height')

  return new XMLSerializer().serializeToString(svg)
}

/** Inject minimal scrollbar and color-scheme defaults into sandboxed HTML srcDoc. */
export function buildSandboxedHtmlSrcDoc(html: string, dark: boolean): string {
  const styleTag = `<style data-aether-preview>:root{color-scheme:${dark ? 'dark' : 'light'};}::-webkit-scrollbar{width:8px;height:8px;}::-webkit-scrollbar-thumb{background:${dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.18)'};border-radius:999px;}::-webkit-scrollbar-track{background:transparent;}</style>`
  const heightScript = `<script data-aether-preview-height>(function(){var last=-1;function send(){try{var root=document.documentElement;var body=document.body;var height=Math.ceil(Math.max(root?root.scrollHeight:0,body?body.scrollHeight:0,body?body.getBoundingClientRect().height:0));if(height>0&&height!==last){last=height;parent.postMessage({type:'aether:inline-preview-height',height:height},'*');}}catch(e){}}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',send);}else{send();}window.addEventListener('load',send);window.addEventListener('resize',send);if(typeof ResizeObserver!=='undefined'){try{var observer=new ResizeObserver(send);observer.observe(document.documentElement);if(document.body){observer.observe(document.body);}}catch(e){}}})();<\/script>`
  let doc: string
  if (/<head[\s>]/i.test(html)) {
    doc = html.replace(/<head([\s>])/i, `<head$1${styleTag}`)
  } else if (/<html[\s>]/i.test(html)) {
    doc = html.replace(/<html([^>]*)>/i, `<html$1><head>${styleTag}</head>`)
  } else {
    doc = `${styleTag}${html}`
  }
  if (/<\/body\s*>/i.test(doc)) {
    return doc.replace(/<\/body\s*>/i, `${heightScript}</body>`)
  }
  return `${doc}${heightScript}`
}
