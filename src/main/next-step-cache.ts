import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  NextStepCacheItem,
  NextStepCacheReadResult,
  NextStepCacheTarget
} from '../shared/ipc'

export const NEXT_STEP_GENERATION_VERSION = 1

interface CacheRow {
  answer_key: string
  items_json: string
  status: string
  generation_version: number
}

function normalizeItems(raw: unknown): NextStepCacheItem[] | null {
  if (!Array.isArray(raw)) return null
  const result: NextStepCacheItem[] = []
  for (const item of raw) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as NextStepCacheItem).id === 'string' &&
      typeof (item as NextStepCacheItem).label === 'string' &&
      typeof (item as NextStepCacheItem).userMessage === 'string'
    ) {
      result.push({
        id: (item as NextStepCacheItem).id,
        label: (item as NextStepCacheItem).label,
        userMessage: (item as NextStepCacheItem).userMessage
      })
      if (result.length >= 3) break
    }
  }
  return result
}

/**
 * 下一步建议本地持久化缓存（SQLite）。
 *
 * 严格按 (engine_scope, session_id) 作为主键：每个会话最多只保留 1 条记录，
 * 新建议生成或失效墓碑写入时直接覆盖旧记录，不保留任何历史轮次副本。
 */
export class NextStepCacheStore {
  private db: DatabaseSync | null = null
  private readonly dbPath: string
  private readonly generationVersion: number

  constructor(dbPath: string, generationVersion = NEXT_STEP_GENERATION_VERSION) {
    this.dbPath = dbPath
    this.generationVersion = generationVersion
  }

  private getDb(): DatabaseSync {
    if (this.db) return this.db
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    const database = new DatabaseSync(this.dbPath)
    database.exec('PRAGMA journal_mode = WAL')
    database.exec('PRAGMA synchronous = NORMAL')
    database.exec(`
      CREATE TABLE IF NOT EXISTS next_step_recommendations (
        engine_scope TEXT NOT NULL,
        session_id TEXT NOT NULL,
        answer_key TEXT NOT NULL,
        items_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        generation_version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (engine_scope, session_id)
      );
    `)
    const columns = database
      .prepare('PRAGMA table_info(next_step_recommendations)')
      .all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === 'generation_version')) {
      database.exec(
        'ALTER TABLE next_step_recommendations ADD COLUMN generation_version INTEGER NOT NULL DEFAULT 0'
      )
    }
    this.db = database
    return database
  }

  read(target: NextStepCacheTarget): NextStepCacheReadResult {
    try {
      const row = this.getDb()
        .prepare(
          `SELECT answer_key, items_json, status, generation_version
           FROM next_step_recommendations
           WHERE engine_scope = ? AND session_id = ?`
        )
        .get(target.engineScope, target.sessionId) as CacheRow | undefined
      if (!row || row.answer_key !== target.answerKey) return { hit: false }
      // 失效墓碑命中后直接返回空结果，不再重新调用模型生成。
      if (row.status !== 'active') return { hit: true, status: 'invalidated', items: [] }
      const parsed = normalizeItems(JSON.parse(row.items_json))
      if (parsed === null) return { hit: false }
      if (parsed.length === 0) {
        return row.generation_version >= this.generationVersion
          ? { hit: true, status: 'active', items: [] }
          : { hit: false }
      }
      return { hit: true, status: 'active', items: parsed }
    } catch (error) {
      console.warn('[nextStepCache] 读取缓存失败:', error)
      return { hit: false }
    }
  }

  write(target: NextStepCacheTarget, items: readonly NextStepCacheItem[]): void {
    try {
      const normalized = normalizeItems(items) ?? []
      this.getDb()
        .prepare(
          `INSERT INTO next_step_recommendations (
             engine_scope, session_id, answer_key, items_json, status, generation_version, updated_at
           ) VALUES (?, ?, ?, ?, 'active', ?, ?)
           ON CONFLICT(engine_scope, session_id) DO UPDATE SET
             answer_key = excluded.answer_key,
             items_json = excluded.items_json,
             status = 'active',
             generation_version = excluded.generation_version,
             updated_at = excluded.updated_at`
        )
        .run(
          target.engineScope,
          target.sessionId,
          target.answerKey,
          JSON.stringify(normalized),
          this.generationVersion,
          Date.now()
        )
    } catch (error) {
      console.warn('[nextStepCache] 写入缓存失败:', error)
    }
  }

  invalidate(target: NextStepCacheTarget): void {
    try {
      this.getDb()
        .prepare(
          `INSERT INTO next_step_recommendations (
             engine_scope, session_id, answer_key, items_json, status, generation_version, updated_at
           ) VALUES (?, ?, ?, '[]', 'invalidated', ?, ?)
           ON CONFLICT(engine_scope, session_id) DO UPDATE SET
             answer_key = excluded.answer_key,
             items_json = '[]',
             status = 'invalidated',
             generation_version = excluded.generation_version,
             updated_at = excluded.updated_at`
        )
        .run(
          target.engineScope,
          target.sessionId,
          target.answerKey,
          this.generationVersion,
          Date.now()
        )
    } catch (error) {
      console.warn('[nextStepCache] 写入失效墓碑失败:', error)
    }
  }

  deleteSession(engineScope: string, sessionId: string): void {
    try {
      this.getDb()
        .prepare(
          `DELETE FROM next_step_recommendations
           WHERE engine_scope = ? AND session_id = ?`
        )
        .run(engineScope, sessionId)
    } catch (error) {
      console.warn('[nextStepCache] 删除会话缓存失败:', error)
    }
  }

  close(): void {
    if (!this.db) return
    try {
      this.db.close()
    } catch (error) {
      console.warn('[nextStepCache] 关闭数据库失败:', error)
    } finally {
      this.db = null
    }
  }
}
