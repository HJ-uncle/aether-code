import type { EngineFileChange } from '@shared/ipc'

/** One command can create many files. Preserve all receipts, while retaining the legacy primary change. */
export function mergeFileChanges(...values: unknown[]): EngineFileChange[] {
  const changes = new Map<string, EngineFileChange>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (!value || typeof value !== 'object') return
    const item = value as Partial<EngineFileChange>
    if (typeof item.id !== 'string' || !item.id || typeof item.path !== 'string' || !item.path ||
      !['write', 'delete'].includes(item.kind ?? '') || !['pending', 'kept', 'reverted'].includes(item.status ?? '') ||
      typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt)) return
    const previous = changes.get(item.id)
    if (previous && (previous.path !== item.path || previous.kind !== item.kind ||
      (previous.sessionId && item.sessionId && previous.sessionId !== item.sessionId))) return
    // Late job snapshots carry pending receipts; they cannot undo an acknowledged decision.
    const status = previous && previous.status !== 'pending' && item.status === 'pending' ? previous.status : item.status
    const oldContent = item.oldContent ?? previous?.oldContent ?? null
    const newContent = item.newContent ?? previous?.newContent ?? null
    // 轻量摘要（initialDisplay=1）会带 deferredContent=true 与 null 内容，不能覆盖已有完整快照。
    const hasPreviousSnapshot = Boolean(previous && !previous.deferredContent && (previous.oldContent !== null || previous.newContent !== null))
    const deferredContent = item.deferredContent === false ? false
      : item.deferredContent === true && hasPreviousSnapshot ? false
      : item.deferredContent ?? previous?.deferredContent
    changes.set(item.id, { ...previous, ...item, status, oldContent, newContent,
      ...(deferredContent !== undefined ? { deferredContent } : {}),
      truncated: previous?.truncated === false ? false : item.truncated ?? previous?.truncated ?? true } as EngineFileChange)
  }
  for (const value of values) visit(value)
  return [...changes.values()]
}

export type TurnFileChangeKind = 'created' | 'modified' | 'deleted'

export interface TurnFileChangeEntry {
  path: string
  kind: TurnFileChangeKind
  count: number
}

export interface TurnFileChangeSummary {
  files: TurnFileChangeEntry[]
  totalFiles: number
  createdCount: number
  modifiedCount: number
  deletedCount: number
}

interface TurnToolFileSource {
  name?: string
  args?: string
  state?: string
  change?: EngineFileChange
  changes?: EngineFileChange[]
  commandJob?: { sessionId?: string; changes?: EngineFileChange[] }
}

const FILE_MUTATION_TOOLS = new Set(['write_file', 'edit_file', 'delete_file'])

export function normalizeFilePathKey(filePath: string): string {
  return filePath.trim().replace(/\\/g, '/')
}

/** 父会话聚合记录只有在显式标注 producerChildSessionId 指向该子会话时才属于子会话。 */
export function ownsFileChange(change: EngineFileChange, sessionId?: string, receiptParentSessionId?: string): boolean {
  if (!sessionId) return true
  return !change.sessionId || change.sessionId === sessionId ||
    Boolean(receiptParentSessionId && change.sessionId === receiptParentSessionId && change.producerChildSessionId === sessionId)
}

function classifyEngineFileChange(change: EngineFileChange): TurnFileChangeKind {
  if (change.kind === 'delete') return 'deleted'
  if (change.isNew === true) return 'created'
  if (change.isNew === false) return 'modified'
  if (change.oldHash === 'missing') return 'created'
  if (!change.deferredContent && change.oldContent === null && !change.truncated && !change.oldHash) return 'created'
  return 'modified'
}

function inferToolPaths(tool: TurnToolFileSource): Array<{ path: string; kind: TurnFileChangeKind }> {
  if (!tool.name || !FILE_MUTATION_TOOLS.has(tool.name) || tool.state !== 'done' || !tool.args) return []
  const kind: TurnFileChangeKind = tool.name === 'delete_file' ? 'deleted' : 'modified'
  try {
    const parsed = JSON.parse(tool.args) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return []
    const out: Array<{ path: string; kind: TurnFileChangeKind }> = []
    if (typeof parsed.path === 'string' && parsed.path.trim()) {
      out.push({ path: parsed.path.trim(), kind })
    }
    if (Array.isArray(parsed.files)) {
      for (const item of parsed.files) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).path === 'string') {
          const p = ((item as Record<string, unknown>).path as string).trim()
          if (p) out.push({ path: p, kind })
        }
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * 汇总本轮对话消息的文件变更列表（供过程区轻量实时摘要使用）。
 * 优先消费引擎下发的 fileChange 事件（挂在 message.fileChanges / tool.changes / tool.change），
 * 并对历史/旧引擎已完成的 write_file / edit_file / delete_file 工具调用做只读回退解析。
 */
export function collectTurnFileChanges(source: {
  fileChanges?: EngineFileChange[]
  tools?: TurnToolFileSource[]
  sessionId?: string
  receiptParentSessionId?: string
}): TurnFileChangeSummary {
  const byPath = new Map<string, TurnFileChangeEntry>()
  const seenIds = new Set<string>()
  const belongsToSession = (change: EngineFileChange): boolean =>
    ownsFileChange(change, source.sessionId, source.receiptParentSessionId)

  const recordChange = (change: EngineFileChange): void => {
    if (!change || !belongsToSession(change) || typeof change.path !== 'string' || !change.path.trim()) return
    const dedupeKey = change.id ? `id:${change.id}` : `${change.toolCallId ?? ''}\0${change.kind}\0${normalizeFilePathKey(change.path)}`
    if (seenIds.has(dedupeKey)) return
    seenIds.add(dedupeKey)
    const normalizedKey = normalizeFilePathKey(change.path)
    const kind = classifyEngineFileChange(change)
    const existing = byPath.get(normalizedKey)
    if (!existing) {
      byPath.set(normalizedKey, { path: change.path.trim(), kind, count: 1 })
      return
    }
    existing.kind = existing.kind === 'created' && kind === 'modified' ? 'created' : kind
    existing.count += 1
  }

  for (const change of source.fileChanges ?? []) {
    recordChange(change)
  }

  for (const tool of source.tools ?? []) {
    const commandChanges = !source.sessionId || tool.commandJob?.sessionId === source.sessionId ||
      Boolean(source.receiptParentSessionId && tool.commandJob?.sessionId === source.receiptParentSessionId)
      ? tool.commandJob?.changes : undefined
    const toolChanges = mergeFileChanges(tool.change, tool.changes, commandChanges).filter(belongsToSession)
    if (toolChanges.length > 0) {
      for (const change of toolChanges) recordChange(change)
      continue
    }
    for (const inferred of inferToolPaths(tool)) {
      const normalizedKey = normalizeFilePathKey(inferred.path)
      if (byPath.has(normalizedKey)) continue
      byPath.set(normalizedKey, { path: inferred.path, kind: inferred.kind, count: 1 })
    }
  }

  const files = [...byPath.values()]
  let createdCount = 0
  let modifiedCount = 0
  let deletedCount = 0
  for (const file of files) {
    if (file.kind === 'created') createdCount += 1
    else if (file.kind === 'deleted') deletedCount += 1
    else modifiedCount += 1
  }
  return {
    files,
    totalFiles: files.length,
    createdCount,
    modifiedCount,
    deletedCount
  }
}
