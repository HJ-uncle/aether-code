import { buildWorkspaceDefinitionRegex } from './preview-definition'

export interface PreviewHoverInfo {
  symbol: string
  signature: string
  kind?: string
  fileName: string
  line: number
  doc?: string
}

interface HoverCacheEntry {
  value: string | null
  expiresAt: number
}

export class PreviewHoverCache {
  private readonly entries = new Map<string, HoverCacheEntry>()
  private readonly maxEntries: number
  private readonly ttlMs: number

  constructor(options?: { maxEntries?: number; ttlMs?: number }) {
    this.maxEntries = options?.maxEntries ?? 64
    this.ttlMs = options?.ttlMs ?? 60_000
  }

  get(key: string, now = Date.now()): string | null | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: string | null, now = Date.now()): void {
    this.entries.delete(key)
    this.entries.set(key, { value, expiresAt: now + this.ttlMs })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function extractLeadingComment(lines: readonly string[], defIndex: number): string {
  const collected: string[] = []
  for (let index = defIndex - 1; index >= 0 && collected.length < 4; index--) {
    const trimmed = lines[index].trim()
    if (!trimmed) break
    if (trimmed.startsWith('//')) {
      collected.unshift(trimmed.replace(/^\/\/\s?/, ''))
      continue
    }
    if (trimmed.endsWith('*/') || trimmed.startsWith('*') || trimmed.startsWith('/**')) {
      const cleaned = trimmed
        .replace(/^\/\*\*\s?/, '')
        .replace(/\*\/$/, '')
        .replace(/^\*\s?/, '')
        .trim()
      if (cleaned) collected.unshift(cleaned)
      if (trimmed.startsWith('/**') || trimmed.startsWith('/*')) break
      continue
    }
    break
  }
  return collected.join('\n')
}

export function findLocalHoverInfo(
  content: string,
  symbolName: string,
  filePath: string
): PreviewHoverInfo | null {
  const trimmed = symbolName.trim()
  if (!trimmed || trimmed.length > 120) return null
  const pattern = new RegExp(buildWorkspaceDefinitionRegex(trimmed))
  const lines = content.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index]
    if (!pattern.test(lineText)) continue
    const signature = lineText.trim().replace(/\s*\{\s*$/, '').slice(0, 180)
    const doc = extractLeadingComment(lines, index)
    return {
      symbol: trimmed,
      signature,
      fileName: basenameOf(filePath),
      line: index + 1,
      doc: doc || undefined
    }
  }
  return null
}

export function formatHoverMarkdown(info: PreviewHoverInfo, language = 'ts'): string {
  const parts: string[] = []
  const lang = language === 'plaintext' ? '' : language
  parts.push(`\`\`\`${lang}\n${info.signature}\n\`\`\``)
  if (info.doc) parts.push(info.doc)
  const meta = info.kind ? `${info.kind} · ${info.fileName}:${info.line}` : `${info.fileName}:${info.line}`
  parts.push(`*${meta}*`)
  return parts.join('\n\n')
}
