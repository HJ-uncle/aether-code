import type { GitBranchCompareFile, GitFileDiff } from '@shared/git-types'
import type { ScopedGitClient } from '@renderer/core/git/git-client'

/** 行内审阅评论（不绑定远端 PR 平台，纯本地 Review -> 发送给当前 AI 会话） */
export interface GitReviewComment {
  id: string
  path: string
  startLine: number
  endLine: number
  side: 'modified' | 'original'
  /** 选中或当前行的代码摘录（可选） */
  excerpt: string
  /** 用户审阅意见 */
  body: string
  /** 若处于分支对比上下文，记录基准分支名 */
  baseRef?: string
}

/** 统一向当前激活会话 Composer 注入引用/审阅内容的浏览器事件 */
export const COMPOSER_INSERT_QUOTE_EVENT = 'aether:composer-insert-quote'

export function dispatchComposerQuote(quotedText: string): boolean {
  const cleaned = quotedText.trim()
  if (!cleaned || typeof window === 'undefined') return false
  window.dispatchEvent(
    new CustomEvent<{ text: string }>(COMPOSER_INSERT_QUOTE_EVENT, {
      detail: { text: cleaned }
    })
  )
  return true
}

const PREFERRED_BASE_BRANCHES = [
  'main',
  'master',
  'develop',
  'dev',
  'origin/main',
  'origin/master',
  'origin/develop'
]

/** 为当前分支智能挑选默认本地对比基准分支（跳过当前分支本身） */
export function pickDefaultBaseBranch(
  currentBranch: string,
  localBranches: string[],
  remoteBranches: string[] = []
): string | null {
  const current = currentBranch.trim()
  const candidates = [...new Set([...localBranches, ...remoteBranches].map((b) => b.trim()).filter(Boolean))]
    .filter((branch) => branch !== current)
  if (candidates.length === 0) return null
  for (const preferred of PREFERRED_BASE_BRANCHES) {
    if (candidates.includes(preferred)) return preferred
  }
  return candidates[0] ?? null
}

/** 把 1 条或多条行内审阅评论格式化为紧凑清晰的 Markdown，供 AI 精准定位修改 */
export function formatReviewCommentsForAi(
  comments: GitReviewComment[],
  context?: { branch?: string; baseRef?: string }
): string {
  const valid = comments.filter((c) => c.body.trim().length > 0)
  if (valid.length === 0) return ''
  const headerParts = ['代码 Review 意见']
  if (context?.baseRef && context?.branch) {
    headerParts.push(`（对比 ${context.baseRef}...${context.branch}）`)
  } else if (context?.baseRef) {
    headerParts.push(`（对比基准 ${context.baseRef}）`)
  }
  const lines: string[] = [`${headerParts.join('')}，请逐条查看并处理：`, '']
  valid.forEach((comment, index) => {
    const range =
      comment.endLine > comment.startLine
        ? `L${comment.startLine}-L${comment.endLine}`
        : `L${comment.startLine}`
    const sideNote = comment.side === 'original' ? '（变更前）' : ''
    lines.push(`${index + 1}. \`${comment.path}:${range}\`${sideNote}`)
    const snippet = comment.excerpt.trim()
    if (snippet) {
      const clipped = snippet.split(/\r?\n/).slice(0, 6).join('\n')
      lines.push('```')
      lines.push(clipped)
      lines.push('```')
    }
    lines.push(`意见：${comment.body.trim()}`)
    lines.push('')
  })
  return lines.join('\n').trim()
}

type BranchCompareDiffClient = Pick<ScopedGitClient, 'gitShowCommitFile'>

/** 串行读取 mergeBase 与 HEAD 两端版本内容，复用既有 gitShowCommitFile 通道 */
export async function loadGitBranchCompareDiff(
  client: BranchCompareDiffClient,
  mergeBase: string,
  file: GitBranchCompareFile
): Promise<GitFileDiff> {
  if (!mergeBase.trim() || !file.path.trim()) throw new Error('基准版本或文件路径无效')
  const code = file.code.toUpperCase().charAt(0)
  const added = code === 'A'
  const deleted = code === 'D'
  const read = async (revision: string, targetPath: string): Promise<string> => {
    const result = await client.gitShowCommitFile(revision, targetPath)
    if (!result.success) {
      throw new Error(result.error || `读取 ${revision.slice(0, 8)} 的文件失败`)
    }
    if (typeof result.content !== 'string') throw new Error('对比文件内容缺失，请刷新重试')
    return result.content
  }
  const oldContent = added ? '' : await read(mergeBase, file.oldPath || file.path)
  const newContent = deleted ? '' : await read('HEAD', file.path)
  return {
    path: file.path,
    oldPath: file.oldPath,
    changeType: deleted
      ? 'deleted'
      : added
        ? 'added'
        : code === 'R'
          ? 'renamed'
          : code === 'C'
            ? 'copied'
            : 'modified',
    binary: file.binary || oldContent.includes('\0') || newContent.includes('\0'),
    oldContent,
    newContent,
    hunks: []
  }
}
