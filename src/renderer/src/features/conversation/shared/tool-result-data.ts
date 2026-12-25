export type ToolResultData = Record<string, unknown> | unknown[]

/** Decode only complete, bounded JSON. Logs, source text and partial streaming
 * results must retain their original formatting instead of being guessed at. */
export function parseToolResultData(text: string): ToolResultData | null {
  if (text.length > 64_000) return null
  let value: unknown = text.trim()
  for (let depth = 0; depth < 3 && typeof value === 'string'; depth++) {
    if (!/^[{[\"]/.test(value.trim())) return null
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' ? value as ToolResultData : null
}

/** Keep ordinary bracketed logs and quoted prose while hiding unreadable JSON. */
export function looksLikeStructuredResult(text: string): boolean {
  return /^(?:\{\s*(?:"|}|$)|\[\s*(?:\{|\[|"|]|$)|\[\s*(?:-?\d[\d.eE+-]*|true|false|null)\s*(?:,|\]$)|"[\s\\]*[\[{])/.test(text.trim())
}
