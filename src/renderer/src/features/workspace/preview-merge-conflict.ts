import {
  planAllConflictsEdits,
  planConflictEdit,
  scanConflicts,
  type ConflictEditPlan,
  type ConflictSide,
  type DocumentMergeConflict
} from '../../core/git/git-conflict-parser'

export type MergeConflictResolution = ConflictSide | 'both'

export interface ConflictLineRangeEdit {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
  text: string
}

export interface ConflictDecorationSpec {
  startLine: number
  endLine: number
  className: string
  overviewToken?: '--git-added' | '--git-author'
}

export function planToLineRangeEdit(
  plan: ConflictEditPlan,
  lineCount: number,
  getLineMaxColumn: (lineNumber: number) => number
): ConflictLineRangeEdit {
  if (plan.includeTrailingNewline && plan.endLine < lineCount) {
    return {
      startLineNumber: plan.startLine,
      startColumn: 1,
      endLineNumber: plan.endLine + 1,
      endColumn: 1,
      text: plan.text
    }
  }
  if (plan.text === '' && plan.startLine > 1 && plan.endLine >= lineCount) {
    return {
      startLineNumber: plan.startLine - 1,
      startColumn: getLineMaxColumn(plan.startLine - 1),
      endLineNumber: plan.endLine,
      endColumn: getLineMaxColumn(plan.endLine),
      text: ''
    }
  }
  return {
    startLineNumber: plan.startLine,
    startColumn: 1,
    endLineNumber: plan.endLine,
    endColumn: getLineMaxColumn(plan.endLine),
    text: plan.text
  }
}

export function buildSingleConflictEdits(
  content: string,
  conflict: DocumentMergeConflict,
  side: MergeConflictResolution,
  lineCount: number,
  getLineMaxColumn: (lineNumber: number) => number
): ConflictLineRangeEdit[] {
  const plan = planConflictEdit(content, conflict, side)
  return [planToLineRangeEdit(plan, lineCount, getLineMaxColumn)]
}

export function buildAllConflictsEdits(
  content: string,
  conflicts: DocumentMergeConflict[],
  side: MergeConflictResolution,
  lineCount: number,
  getLineMaxColumn: (lineNumber: number) => number
): ConflictLineRangeEdit[] {
  return planAllConflictsEdits(content, conflicts, side).map(plan =>
    planToLineRangeEdit(plan, lineCount, getLineMaxColumn)
  )
}

export function buildConflictDecorationSpecs(
  conflicts: readonly DocumentMergeConflict[]
): ConflictDecorationSpec[] {
  const specs: ConflictDecorationSpec[] = []
  for (const conflict of conflicts) {
    specs.push({
      startLine: conflict.rangeStart,
      endLine: conflict.rangeStart,
      className: 'work-code-conflict--current-header',
      overviewToken: '--git-added'
    })
    if (conflict.current.contentEndLine >= conflict.current.contentStartLine) {
      specs.push({
        startLine: conflict.current.contentStartLine,
        endLine: conflict.current.contentEndLine,
        className: 'work-code-conflict--current-content'
      })
    }
    for (const ancestor of conflict.commonAncestors) {
      if (ancestor.end >= ancestor.start) {
        specs.push({
          startLine: ancestor.start,
          endLine: ancestor.end,
          className: 'work-code-conflict--ancestor'
        })
      }
    }
    specs.push({
      startLine: conflict.splitterLine,
      endLine: conflict.splitterLine,
      className: 'work-code-conflict--splitter'
    })
    if (conflict.incoming.contentEndLine >= conflict.incoming.contentStartLine) {
      specs.push({
        startLine: conflict.incoming.contentStartLine,
        endLine: conflict.incoming.contentEndLine,
        className: 'work-code-conflict--incoming-content'
      })
    }
    specs.push({
      startLine: conflict.endLine,
      endLine: conflict.endLine,
      className: 'work-code-conflict--incoming-header',
      overviewToken: '--git-author'
    })
  }
  return specs
}

export function scanMergeConflictsFast(content: string): DocumentMergeConflict[] {
  if (!content.includes('<<<<<<<')) return []
  return scanConflicts(content)
}

export interface ConflictSideAuthorInfo {
  author: string
  shortHash?: string
  subject?: string
  ref?: string
}

export interface MergeConflictAuthors {
  current?: ConflictSideAuthorInfo
  incoming?: ConflictSideAuthorInfo
}

export function extractIncomingConflictRef(conflicts: readonly DocumentMergeConflict[]): string | undefined {
  for (const item of conflicts) {
    const token = item.incoming.headerLabel.trim().split(/\s+/)[0] ?? ''
    if (token && !token.startsWith('-')) return token
  }
  return undefined
}

export function formatConflictActionLabel(baseLabel: string, info?: ConflictSideAuthorInfo): string {
  const author = info?.author.trim()
  if (!author) return baseLabel
  const shortAuthor = author.length > 20 ? `${author.slice(0, 19)}…` : author
  return `${baseLabel} (${shortAuthor})`
}

export function formatConflictSideTooltip(baseLabel: string, info?: ConflictSideAuthorInfo): string {
  if (!info?.author.trim()) return baseLabel
  const detail = [info.author.trim(), info.subject?.trim(), info.shortHash?.trim()].filter(Boolean).join(' · ')
  return `${baseLabel}：${detail}`
}
