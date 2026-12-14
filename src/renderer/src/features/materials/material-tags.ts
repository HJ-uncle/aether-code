import type { MaterialCard } from '@shared/project-material-contract'
import { subscribeEngineSource } from '@renderer/core/engine/source'
import { assertMaterialScope, getMaterialCard, type MaterialScope } from './material-store'
import { normalizeMaterialTags, type MaterialTags, type MaterialTagKey, type MaterialTagCatalogue } from './material-tags-contract'

export const EMPTY_MATERIAL_TAGS: MaterialTags = Object.freeze({ revision: 0, labels: Object.freeze([]), keys: Object.freeze([]) })

// Tags deliberately live outside the legacy card database. An older client may
// replace a whole card, but it cannot erase metadata it does not open.
const DB_NAME = 'aether-project-material-tags'
const CARDS = 'cards'
interface TagRow { project: string; id: string; revision: number; labels: readonly string[] }
let opening: Promise<IDBDatabase> | undefined
function database(): Promise<IDBDatabase> {
  if (opening) return opening
  const attempt = new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1)
    open.onupgradeneeded = () => open.result.createObjectStore(CARDS, { keyPath: ['project', 'id'] }).createIndex('project', 'project')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      db.onversionchange = () => { db.close(); if (opening === attempt) opening = undefined }
      db.onclose = () => { if (opening === attempt) opening = undefined }
      resolve(db)
    }
  })
  opening = attempt
  void attempt.catch(() => { if (opening === attempt) opening = undefined })
  return attempt
}
function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
function abort(tx: IDBTransaction): void {
  try { tx.abort() } catch { /* An implicit abort may already have happened. */ }
}
function checkSharedScope(scope: MaterialScope): void {
  if (scope.library !== 'shared') throw new Error('自定义标签仅用于共享素材库。')
}
function value(row: TagRow | undefined): MaterialTags {
  if (!row) return EMPTY_MATERIAL_TAGS
  if (!Number.isSafeInteger(row.revision) || row.revision < 1 || !Array.isArray(row.labels)) throw new Error('素材标签记录无效，请重试。')
  return Object.freeze({ revision: row.revision, ...normalizeMaterialTags(row.labels) })
}
async function transaction<T>(scope: MaterialScope, mode: IDBTransactionMode, run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  checkSharedScope(scope)
  const db = await database()
  await assertMaterialScope(scope)
  const tx = db.transaction(CARDS, mode)
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('标签事务已中断，未保存更改。'))
  })
  const unsubscribe = subscribeEngineSource(() => abort(tx))
  try {
    const [answer] = await Promise.all([run(tx), done])
    await assertMaterialScope(scope)
    return answer
  } catch (error) {
    abort(tx)
    throw error
  } finally { unsubscribe() }
}

/** The card store remains the authority for authorization and visibility. */
export async function readMaterialTagCatalogue(scope: MaterialScope, cards: readonly MaterialCard[]): Promise<MaterialTagCatalogue> {
  checkSharedScope(scope)
  const allowed = new Set(cards.filter(card => !card.archived).map(card => card.id))
  return transaction(scope, 'readonly', async tx => {
    const rows: TagRow[] = await result(tx.objectStore(CARDS).index('project').getAll(scope.key))
    const catalogue: Record<string, MaterialTags> = Object.create(null)
    for (const id of allowed) catalogue[id] = EMPTY_MATERIAL_TAGS
    for (const row of rows) if (allowed.has(row.id) && row.project === scope.key) catalogue[row.id] = value(row)
    return catalogue as MaterialTagCatalogue
  })
}

export async function saveMaterialTags(scope: MaterialScope, cardId: string, expectedRevision: number, labels: readonly string[]): Promise<MaterialTags> {
  checkSharedScope(scope)
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('标签版本无效，请重新打开。')
  // A stale tag key or copied card ID is not a grant to the shared partition.
  await getMaterialCard(scope, cardId)
  const next = normalizeMaterialTags(labels)
  return transaction(scope, 'readwrite', async tx => {
    const store = tx.objectStore(CARDS)
    const previous: TagRow | undefined = await result(store.get([scope.key, cardId]))
    const current = value(previous)
    if (current.revision !== expectedRevision) throw new Error('标签已被其他会话修改，请重新打开素材库后再编辑。')
    if (previous && next.keys.every((key: MaterialTagKey, index: number) => key === current.keys[index]) && next.keys.length === current.keys.length) return current
    const revision = current.revision + 1
    await result(store.put({ project: scope.key, id: cardId, revision, labels: next.labels } satisfies TagRow))
    return Object.freeze({ revision, ...next })
  })
}

export async function saveSharedMaterialTags(scope: MaterialScope, card: MaterialCard, expectedRevision: number, labels: readonly string[]): Promise<MaterialTags> {
  try {
    return await saveMaterialTags(scope, card.id, expectedRevision, labels)
  } catch (error) {
    const reason = error instanceof Error ? error.message : '未知错误'
    throw new Error(`素材卡已保存，但标签未保存成功：${reason} 可重试标签保存，不会重复建卡。`, { cause: error })
  }
}
