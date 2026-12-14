import {
  cleanMaterialName, isDefaultMaterialWorkspace, materialNameKey, materialScopeKey,
  MATERIAL_KINDS, MATERIAL_MAX_DESCRIPTION, MATERIAL_MAX_FILE_BYTES, MATERIAL_MAX_IMAGES, SHARED_MATERIAL_SCOPE_KEY,
  type MaterialCard, type MaterialMedia, type MaterialOrigin
} from '@shared/project-material-contract'
import { readResultImage } from '@renderer/core/engine/client'
import { assertEngineSource, getEngineSource, getEngineStorageKey, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { sessionWorkspaceContext } from '@renderer/core/workspace/fs-client'
import { isSessionScratchPath, sessionWorkspacePathKey, validSessionWorkspacePath } from '../workspace/workspace-history'

export type MaterialLibraryKind = 'shared' | 'legacy'

export interface MaterialScope {
  readonly sessionId: string
  readonly root: string
  readonly projectKey: string
  readonly library: MaterialLibraryKind
  readonly key: string
  readonly isDefault: boolean
  readonly source: number
  readonly expectedEngine: Readonly<ReturnType<typeof getExpectedEngine>>
  readonly bindingEpoch?: string
}

type Connection = Pick<MaterialScope, 'source' | 'expectedEngine'>
const issued = new WeakSet<MaterialScope>()
const bindingChanged = (): Error => new Error('素材库的工作区绑定已变化，请重新打开。')
const projectKeyFor = (verifiedRoot: string, isDefault: boolean): string =>
  materialScopeKey(getEngineStorageKey(), isDefault ? null : sessionWorkspacePathKey(verifiedRoot))
const libraryKeyFor = (library: MaterialLibraryKind, projectKey: string): string =>
  library === 'shared' ? materialScopeKey(getEngineStorageKey(), SHARED_MATERIAL_SCOPE_KEY) : projectKey

function checkConnection(target: Connection): void {
  assertEngineSource(target.source)
  if (JSON.stringify(target.expectedEngine) !== JSON.stringify(getExpectedEngine())) throw bindingChanged()
}

function issueScope(workspace: Omit<MaterialScope, 'key' | 'library'>, library: MaterialLibraryKind): MaterialScope {
  const scope = Object.freeze({ ...workspace, library, key: libraryKeyFor(library, workspace.projectKey) })
  issued.add(scope)
  return scope
}

export async function openMaterialScope(sessionId: string, projectRoot: string | null, library: MaterialLibraryKind = 'shared'): Promise<MaterialScope> {
  if (!sessionId.trim()) throw new Error('请先进入会话，再打开素材库。')
  if (projectRoot !== null && !validSessionWorkspacePath(projectRoot)) throw new Error('请先为任务选择有效的项目目录。')
  const wantDefault = projectRoot === null || isSessionScratchPath(projectRoot)
  const target = { source: getEngineSource(), expectedEngine: Object.freeze(getExpectedEngine()) }
  checkConnection(target)
  const context = await sessionWorkspaceContext(sessionId, wantDefault ? null : projectRoot)
  checkConnection(target)
  if (context.sessionId !== sessionId || !validSessionWorkspacePath(context.root)) throw bindingChanged()
  const liveIsDefault = isDefaultMaterialWorkspace(context.root, context.epoch)
  if (liveIsDefault !== wantDefault) throw bindingChanged()
  if (!wantDefault && sessionWorkspacePathKey(context.root) !== sessionWorkspacePathKey(projectRoot!)) throw bindingChanged()
  return issueScope({
    ...target,
    sessionId,
    root: context.root,
    projectKey: projectKeyFor(context.root, wantDefault),
    isDefault: wantDefault,
    bindingEpoch: context.epoch
  }, library)
}

export function forMaterialLibrary(scope: MaterialScope, library: MaterialLibraryKind): MaterialScope {
  checkScope(scope)
  return scope.library === library ? scope : issueScope(scope, library)
}

function checkScope(scope: MaterialScope): void {
  // A persisted key or receipt is not a grant to the current session or library.
  if (!issued.has(scope)) throw bindingChanged()
  checkConnection(scope)
  if (scope.projectKey !== projectKeyFor(scope.root, scope.isDefault) || scope.key !== libraryKeyFor(scope.library, scope.projectKey)) throw bindingChanged()
}

export async function assertMaterialScope(scope: MaterialScope): Promise<void> {
  checkScope(scope)
  // fs-client coalesces only in-flight directory checks per engine + session.
  const current = await sessionWorkspaceContext(scope.sessionId, scope.isDefault ? null : scope.root)
  checkScope(scope)
  if (current.sessionId !== scope.sessionId || !validSessionWorkspacePath(current.root)) throw bindingChanged()
  const liveIsDefault = isDefaultMaterialWorkspace(current.root, current.epoch)
  if (liveIsDefault !== scope.isDefault || sessionWorkspacePathKey(current.root) !== sessionWorkspacePathKey(scope.root) || current.epoch !== scope.bindingEpoch) throw bindingChanged()
}

// All stores use compound keys starting with the authenticated library key. Only
// `bytes` holds Blobs: listing heads or checking occupied names never reads them.
const DB_NAME = 'aether-project-materials'
const HEADS = 'heads', VERSIONS = 'versions', NAMES = 'names', MEDIA = 'media', BYTES = 'bytes'
let opening: Promise<IDBDatabase> | undefined
function database(): Promise<IDBDatabase> {
  if (opening) return opening
  const attempt = new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1)
    open.onupgradeneeded = () => {
      const db = open.result
      db.createObjectStore(HEADS, { keyPath: ['project', 'card.id'] }).createIndex('project', 'project')
      db.createObjectStore(VERSIONS, { keyPath: ['project', 'card.id', 'card.version'] })
      db.createObjectStore(NAMES, { keyPath: ['project', 'name'] })
      db.createObjectStore(MEDIA, { keyPath: ['project', 'media.id'] })
      db.createObjectStore(BYTES)
    }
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
  try { tx.abort() } catch { /* A native error may already have aborted it. */ }
}
async function transaction<T>(scope: MaterialScope, stores: string[], mode: IDBTransactionMode, run: (tx: IDBTransaction) => Promise<T>, verifyResult?: (value: T) => Promise<void>): Promise<T> {
  checkScope(scope)
  const db = await database()
  await assertMaterialScope(scope)
  checkScope(scope)
  const tx = db.transaction(stores, mode)
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('素材库事务已中断，未保存更改。'))
  })
  const unsubscribe = subscribeEngineSource(() => abort(tx))
  try {
    // Only IndexedDB requests are awaited inside run; crypto and engine calls
    // there would allow an implicit commit between validation and the writes.
    const [value] = await Promise.all([run(tx), done])
    if (verifyResult) await verifyResult(value)
    await assertMaterialScope(scope)
    return value
  } catch (error) {
    abort(tx)
    throw error
  } finally { unsubscribe() }
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const AUDIO_TYPES = new Set(['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/flac', 'audio/webm'])
const MIME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['audio/x-wav', 'audio/wav'], ['audio/vnd.wave', 'audio/wav'], ['audio/wave', 'audio/wav'], ['audio/mp3', 'audio/mpeg'],
  ['audio/x-m4a', 'audio/mp4'], ['audio/m4a', 'audio/mp4'], ['audio/x-flac', 'audio/flac'], ['audio/x-aac', 'audio/aac']
])
const FORMATS = '素材仅支持 PNG、JPEG、WebP 图片或可播放的标准音频。'
const missingMedia = (): Error => new Error('素材原件缺失，或媒体标识、来源与校验值不符。')
const mimeOf = (blob: Blob): string => {
  const type = blob.type.split(';', 1)[0].trim().toLowerCase()
  return MIME_ALIASES.get(type) ?? type
}
function fileSize(size: number): void {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MATERIAL_MAX_FILE_BYTES) throw new Error('素材文件不能为空，单个文件不能超过 20 MiB。')
}
function bounded(value: string, max: number, field: string): string {
  // The receipt contract and browser text-field maxLength both use UTF-16 length.
  if (typeof value !== 'string' || value.length > max) throw new Error(`${field}不能超过 ${max} 个字符。`)
  return value
}
function identity(value: string, max: number): boolean {
  return typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
}
function copyOrigin(origin: MaterialOrigin | undefined): MaterialOrigin | undefined {
  if (origin === undefined) return undefined
  if (!origin || ![origin.sessionId, origin.runId, origin.assetId].every(id => identity(id, 512)) || (origin.prompt !== undefined && typeof origin.prompt !== 'string')) throw new Error('生成图的来源记录无效。')
  return { sessionId: origin.sessionId, runId: origin.runId, assetId: origin.assetId, ...(origin.prompt !== undefined ? { prompt: origin.prompt } : {}) }
}
function copyMedia(media: MaterialMedia, kind: 'image' | 'audio'): MaterialMedia {
  const { id, sha256, name, mime, size, label } = media
  if (!identity(id, 128) || typeof sha256 !== 'string' || !/^[a-f\d]{64}$/.test(sha256) || !identity(name, 8192) || /[\\/]/.test(name)) throw missingMedia()
  if (!(kind === 'image' ? IMAGE_TYPES : AUDIO_TYPES).has(mime)) throw new Error(FORMATS)
  if (kind !== 'image' && media.origin !== undefined) throw new Error('仅生成图可关联原图来源。')
  const origin = copyOrigin(media.origin)
  fileSize(size)
  return { id, sha256, name, mime, size, label: bounded(label, 80, '素材用途'), ...(origin ? { origin } : {}) }
}
function sameOriginal(left: MaterialMedia, right: MaterialMedia): boolean {
  // Labels are editable per card/version. Neither dedup nor relabeling may
  // transfer a generated image's locator to another same-hash media instance.
  return left.id === right.id && left.sha256 === right.sha256 && left.mime === right.mime && left.size === right.size && left.name === right.name &&
    left.origin?.sessionId === right.origin?.sessionId && left.origin?.runId === right.origin?.runId && left.origin?.assetId === right.origin?.assetId && left.origin?.prompt === right.origin?.prompt
}
function namesOf(card: MaterialCard): string[] { return [card.name, ...card.aliases].map(materialNameKey) }
function copyCard(card: MaterialCard): MaterialCard {
  if (!UUID.test(card.id) || typeof card.archived !== 'boolean' || !Object.hasOwn(MATERIAL_KINDS, card.kind) || !Number.isSafeInteger(card.version) || card.version < 0 || card.version >= Number.MAX_SAFE_INTEGER) throw new Error('素材卡标识、类型或版本无效。')
  if (!Array.isArray(card.aliases)) throw new Error('素材别名无效。')
  const name = cleanMaterialName(card.name), aliases = Array.from(card.aliases, cleanMaterialName)
  if (new Set([name, ...aliases].map(materialNameKey)).size !== aliases.length + 1) throw new Error('素材名称和别名不能重复。')
  if (!Array.isArray(card.images) || card.images.length < 1 || card.images.length > MATERIAL_MAX_IMAGES) throw new Error(`每张素材卡需要 1–${MATERIAL_MAX_IMAGES} 张图片。`)
  const images = Array.from(card.images, image => copyMedia(image, 'image'))
  if (!images.some(image => image.id === card.defaultImageId)) throw new Error('首选图必须是卡内图片。')
  const voice = card.voice === undefined ? undefined : copyMedia(card.voice, 'audio')
  if (card.voiceId !== undefined && !identity(card.voiceId, 512)) throw new Error('音色标识无效。')
  const ids = [...images.map(image => image.id), ...(voice ? [voice.id] : [])]
  if (new Set(ids).size !== ids.length) throw new Error('卡内媒体标识不能重复。')
  return { id: card.id, version: card.version, kind: card.kind, name, aliases,
    description: bounded(card.description, MATERIAL_MAX_DESCRIPTION, '素材描述'), details: bounded(card.details, 900, '素材详情'), images,
    defaultImageId: card.defaultImageId, ...(voice ? { voice } : {}), ...(card.voiceId !== undefined ? { voiceId: card.voiceId } : {}), archived: card.archived }
}

async function digest(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}
interface VerifiedBlob { blob: Blob; sha256: string; mime: string }
// Cache only the inspection of this exact object. No grant or caller-supplied
// digest is cached, and a closed draft does not keep its original bytes alive.
const inspected = new WeakMap<Blob, Promise<VerifiedBlob>>()
async function validateContent(blob: Blob, mime: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  if (IMAGE_TYPES.has(mime)) {
    const tag = (start: number, end: number): string => String.fromCharCode(...bytes.subarray(start, end))
    const genuine = mime === 'image/png' ? tag(0, 8) === '\x89PNG\r\n\x1a\n'
      : mime === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : tag(0, 4) === 'RIFF' && tag(8, 12) === 'WEBP'
    if (!genuine) throw new Error('图片格式与文件内容不符。')
    // Also reject truncated/undecodable uploads. Only the original Blob is stored.
    try { (await createImageBitmap(blob, { resizeWidth: 1, resizeHeight: 1 })).close() }
    catch { throw new Error('素材图片无法解码。') }
    return
  }
  // A media element sniffs the actual tracks, not the filename. Video dimensions
  // reject video containers renamed to .m4a/.webm without playing any media.
  const probe = document.createElement('video')
  if (!probe.canPlayType(mime)) throw new Error(FORMATS)
  const url = URL.createObjectURL(blob)
  try {
    await new Promise<void>((resolve, reject) => {
      probe.preload = 'metadata'
      probe.onloadedmetadata = () => !probe.videoWidth && !probe.videoHeight ? resolve() : reject(new Error('声音文件不能包含视频轨道。'))
      probe.onerror = () => reject(new Error('素材声音无法播放。'))
      probe.src = url
    })
  } finally {
    probe.onloadedmetadata = probe.onerror = null
    probe.removeAttribute('src'); probe.load(); URL.revokeObjectURL(url)
  }
}
function inspect(original: Blob): Promise<VerifiedBlob> {
  if (!(original instanceof Blob)) throw missingMedia()
  fileSize(original.size)
  const mime = mimeOf(original)
  if (!IMAGE_TYPES.has(mime) && !AUDIO_TYPES.has(mime)) throw new Error(FORMATS)
  const hit = inspected.get(original)
  if (hit) return hit
  const facts = (async (): Promise<VerifiedBlob> => {
    const bytes = await original.arrayBuffer()
    if (bytes.byteLength !== original.size) throw missingMedia()
    // File inputs can be backed by a user-editable disk file. Persist exactly
    // the bytes we inspected, never a later read/slice of that external file.
    const blob = new Blob([bytes], { type: mime })
    await validateContent(blob, mime, new Uint8Array(bytes))
    const verified = { blob, mime, sha256: await digest(bytes) }
    inspected.set(blob, Promise.resolve(verified))
    return verified
  })()
  inspected.set(original, facts)
  void facts.catch(() => { if (inspected.get(original) === facts) inspected.delete(original) })
  return facts
}
interface PreparedMedia { media: MaterialMedia; blob: Blob }
export async function prepareMaterialMedia(file: File, label = '', origin?: MaterialOrigin): Promise<PreparedMedia> {
  const source = copyOrigin(origin)
  const { blob, sha256, mime } = await inspect(file)
  const media = copyMedia({ id: crypto.randomUUID(), sha256, mime, size: blob.size, name: file.name, label, origin: source }, IMAGE_TYPES.has(mime) ? 'image' : 'audio')
  return { media, blob }
}

interface CardRow { project: string; card: MaterialCard }
interface MediaRow { project: string; media: MaterialMedia }
interface NameRow { project: string; name: string; owner: string }

export async function listMaterialCards(scope: MaterialScope): Promise<MaterialCard[]> {
  return transaction(scope, [HEADS], 'readonly', async tx => {
    const rows: CardRow[] = await result(tx.objectStore(HEADS).index('project').getAll(scope.key))
    return rows.map(row => row.card).filter(card => !card.archived).sort((a, b) => a.name.localeCompare(b.name))
  })
}
export async function getMaterialCard(scope: MaterialScope, id: string, version?: number): Promise<MaterialCard> {
  if (!UUID.test(id) || (version !== undefined && (!Number.isSafeInteger(version) || version <= 0))) throw new Error('素材卡标识或版本无效。')
  return transaction(scope, [HEADS, VERSIONS], 'readonly', async tx => {
    const head: CardRow | undefined = await result(tx.objectStore(HEADS).get([scope.key, id]))
    if (!head) throw new Error('当前素材库中没有这张素材卡。')
    // A stale suggestion must not select even a pinned version after archival.
    // Already-sent messages have their own receipt and bytes, not a live card.
    if (head.card.archived) throw new Error('素材卡已归档，不能再选用。')
    if (version === undefined || version === head.card.version) return head.card
    const pinned: CardRow | undefined = await result(tx.objectStore(VERSIONS).get([scope.key, id, version]))
    if (!pinned) throw new Error('素材卡版本不存在。')
    return pinned.card
  })
}
export async function readMaterialBlob(scope: MaterialScope, media: MaterialMedia): Promise<Blob> {
  const wanted = copyMedia(media, IMAGE_TYPES.has(media.mime) ? 'image' : 'audio')
  return transaction(scope, [MEDIA, BYTES], 'readonly', async tx => {
    const stored: MediaRow | undefined = await result(tx.objectStore(MEDIA).get([scope.key, wanted.id]))
    if (!stored || !sameOriginal(stored.media, wanted)) throw missingMedia()
    const bytes: unknown = await result(tx.objectStore(BYTES).get([scope.key, wanted.sha256]))
    if (!(bytes instanceof Blob) || bytes.size !== wanted.size || mimeOf(bytes) !== wanted.mime) throw missingMedia()
    return bytes
  }, async blob => {
    // Check actual bytes, not just their IDB key, before the final scope check.
    if (await digest(await blob.arrayBuffer()) !== wanted.sha256) throw missingMedia()
  })
}

export async function saveMaterialCard(scope: MaterialScope, card: MaterialCard, pending: readonly PreparedMedia[] = []): Promise<MaterialCard> {
  checkScope(scope)
  // Snapshot mutable UI input synchronously. Head, names and media must all
  // describe the same edit even if a slow digest overlaps another UI action.
  const draft = copyCard(card), members = draft.voice ? [...draft.images, draft.voice] : draft.images
  const newBlobs = new Map<string, Blob>()
  for (const { media, blob } of pending) {
    const member = members.find(m => m.id === media.id)
    if (!member || !sameOriginal(member, media) || newBlobs.has(member.id) || !(blob instanceof Blob) || blob.size !== member.size || mimeOf(blob) !== member.mime) throw missingMedia()
    newBlobs.set(member.id, blob)
  }
  if (newBlobs.size) {
    await assertMaterialScope(scope)
    for (const member of members) {
      const blob = newBlobs.get(member.id)
      if (!blob) continue
      const verified = await inspect(blob)
      if (verified.sha256 !== member.sha256) throw missingMedia()
      newBlobs.set(member.id, verified.blob)
      if (member.origin) {
        if (member.origin.sessionId !== scope.sessionId) throw new Error('只能在生成原图的会话中关联来源。')
        checkScope(scope)
        // Main verifies the immutable publication's owner, size, MIME and SHA.
        // A matching local hash alone never grants access to an engine locator.
        const { sessionId, runId, assetId } = member.origin
        await readResultImage({ sessionId, runId, assetId, sha256: member.sha256, size: member.size, mimeType: member.mime })
        checkScope(scope)
      }
    }
  }
  return writeMaterialCard(scope, draft, newBlobs)
}

export async function copyMaterialToShared(scope: MaterialScope, id: string, version: number, name: string, aliases: readonly string[]): Promise<MaterialCard> {
  checkScope(scope)
  if (scope.library !== 'legacy') throw new Error('只能将旧素材库中的卡片复制到共享库。')
  const shared = forMaterialLibrary(scope, 'shared')
  const selectedAliases = [...aliases]
  const original = await getMaterialCard(scope, id)
  if (original.version !== version) throw new Error('旧素材版本已变化，请重新打开后再复制。')
  const draft = copyCard({ ...original, id: crypto.randomUUID(), version: 0, name, aliases: selectedAliases })
  const blobs = new Map<string, Blob>()
  for (const media of draft.voice ? [...draft.images, draft.voice] : draft.images) {
    // Only a verified original from the bound legacy library may carry its provenance across.
    blobs.set(media.id, await readMaterialBlob(scope, media))
  }
  return writeMaterialCard(shared, draft, blobs, { key: scope.key, id, version })
}

async function writeMaterialCard(scope: MaterialScope, draft: MaterialCard, newBlobs: ReadonlyMap<string, Blob>, copiedFrom?: { key: string; id: string; version: number }): Promise<MaterialCard> {
  const members = draft.voice ? [...draft.images, draft.voice] : draft.images
  return transaction(scope, [HEADS, VERSIONS, NAMES, MEDIA, BYTES], 'readwrite', async tx => {
    const project = scope.key, heads = tx.objectStore(HEADS), names = tx.objectStore(NAMES), originals = tx.objectStore(MEDIA), bytes = tx.objectStore(BYTES)
    if (copiedFrom) {
      const original: CardRow | undefined = await result(heads.get([copiedFrom.key, copiedFrom.id]))
      if (!original || original.card.archived || original.card.version !== copiedFrom.version) throw new Error('旧素材已归档或版本已变化，未复制到共享库。')
    }
    const head: CardRow | undefined = await result(heads.get([project, draft.id]))
    if ((head?.card.version ?? 0) !== draft.version) throw new Error('素材卡版本冲突，请重新加载后再编辑。')
    if (head?.card.archived) throw new Error('素材卡已归档，不能再编辑。')
    const nextNames = new Set(namesOf(draft))
    for (const name of nextNames) {
      const claim: NameRow | undefined = await result(names.get([project, name]))
      if (claim && claim.owner !== draft.id) throw new Error('当前素材库已有相同的素材名称或别名。')
    }
    for (const member of members) {
      const stored: MediaRow | undefined = await result(originals.get([project, member.id]))
      if (stored ? !sameOriginal(stored.media, member) : !newBlobs.has(member.id)) throw missingMedia()
      const address = [project, member.sha256]
      if (await result(bytes.getKey(address)) === undefined) {
        const blob = newBlobs.get(member.id)
        if (!blob) throw missingMedia()
        await result(bytes.add(blob, address))
      }
      if (!stored) await result(originals.add({ project, media: member } satisfies MediaRow))
    }
    const saved = { ...draft, version: draft.version + 1 }, row: CardRow = { project, card: saved }
    // Renaming releases only this head's obsolete names. Archival still owns its
    // name/aliases within the project; no ambiguous reuse with an archived card.
    for (const name of head ? namesOf(head.card) : []) if (!nextNames.has(name)) await result(names.delete([project, name]))
    for (const name of nextNames) await result(names.put({ project, name, owner: draft.id } satisfies NameRow))
    checkScope(scope)
    await result(tx.objectStore(VERSIONS).add(row))
    await result(heads.put(row))
    return saved
  })
}
