export interface PreviewDefinitionCandidate {
  path: string
  name: string
  line: number
  column: number
  kind?: string
  preview?: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase()
}

function dirnameOf(value: string): string {
  const normalized = normalizePath(value)
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(0, index) : ''
}

function basenameOf(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

export function buildWorkspaceDefinitionRegex(symbolName: string): string {
  const escaped = escapeRegExp(symbolName)
  return `\\b(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function|class|interface|type|enum|const|let|var|def|func|struct|trait|fn)\\s+${escaped}\\b`
}

export function findLocalDefinitions(
  content: string,
  symbolName: string,
  filePath: string
): PreviewDefinitionCandidate[] {
  const trimmed = symbolName.trim()
  if (!trimmed || trimmed.length > 120) return []
  const pattern = new RegExp(buildWorkspaceDefinitionRegex(trimmed))
  const lines = content.split(/\r?\n/)
  const results: PreviewDefinitionCandidate[] = []
  const fileName = basenameOf(filePath)
  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index]
    const match = pattern.exec(lineText)
    if (!match) continue
    const symbolOffset = lineText.indexOf(trimmed, match.index)
    results.push({
      path: filePath,
      name: fileName,
      line: index + 1,
      column: (symbolOffset >= 0 ? symbolOffset : match.index) + 1,
      preview: lineText.trim().slice(0, 120)
    })
    if (results.length >= 12) break
  }
  return results
}

export function rankDefinitionCandidates(
  candidates: readonly PreviewDefinitionCandidate[],
  currentFilePath: string,
  currentLine?: number
): PreviewDefinitionCandidate[] {
  const currentNorm = normalizePath(currentFilePath)
  const currentDir = dirnameOf(currentFilePath)
  const seen = new Set<string>()
  const unique: PreviewDefinitionCandidate[] = []
  for (const item of candidates) {
    const normPath = normalizePath(item.path)
    if (currentLine !== undefined && normPath === currentNorm && item.line === currentLine) continue
    const key = `${normPath}:${item.line}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  return unique.sort((a, b) => {
    const aNorm = normalizePath(a.path)
    const bNorm = normalizePath(b.path)
    const aSameFile = aNorm === currentNorm ? 0 : 1
    const bSameFile = bNorm === currentNorm ? 0 : 1
    if (aSameFile !== bSameFile) return aSameFile - bSameFile
    const aSameDir = dirnameOf(a.path) === currentDir ? 0 : 1
    const bSameDir = dirnameOf(b.path) === currentDir ? 0 : 1
    if (aSameDir !== bSameDir) return aSameDir - bSameDir
    if (aNorm.length !== bNorm.length) return aNorm.length - bNorm.length
    return a.line - b.line
  })
}
