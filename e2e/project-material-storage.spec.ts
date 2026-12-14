/** 项目素材存储：真实 Chromium IndexedDB；只替换引擎绑定/原图桥，不依赖 Electron、实际账号或 mock-idb。 */
import { chromium, expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import type { EngineRequestInput, EngineResultImageInput } from '../src/shared/ipc'
import type { MaterialCard, MaterialMedia } from '../src/shared/project-material-contract'

type Store = typeof import('../src/renderer/src/features/materials/material-store')
type Source = typeof import('../src/renderer/src/core/engine/source')
interface Fixture {
  store: Store
  tags: typeof import('../src/renderer/src/features/materials/material-tags')
  source: Source
  connect(account?: string, endpoint?: string): void
  bindings: Record<string, { root: string; epoch?: string }>
  asset: { id: string; sha: string; bytes: Uint8Array<ArrayBuffer> } | null
  assetCalls: number
  directoryCalls: number
  directoryHook?: () => void | Promise<void>
  png(name: string, color?: string): Promise<File>
  card(name: string, images: MaterialMedia[]): MaterialCard
  reason(f: () => Promise<unknown>): Promise<string | null>
}
declare global { interface Window { storageProbe: Fixture } }
const root = resolve(__dirname, '..')
const endpoint = 'https://fixture.invalid'
const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
test.use({ launchOptions: { executablePath } })
let server: ViteDevServer, url: string

test.beforeAll(async () => {
  server = await createServer({ root, configFile: false, logLevel: 'error', cacheDir: resolve(root, '.e2e-tmp/project-material-storage/vite-cache'),
    resolve: { alias: { '@renderer': resolve(root, 'src/renderer/src'), '@shared': resolve(root, 'src/shared') } },
    optimizeDeps: { noDiscovery: true, include: [] }, server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [{ name: 'material-store-test-document', configureServer(s) {
      s.middlewares.use('/material-storage-test', (_req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end('<!doctype html><title>Material storage</title>')
      })
    } }] })
  await server.listen(); url = server.resolvedUrls!.local[0] + 'material-storage-test'
})
test.afterAll(async () => { await server?.close() })

test.beforeEach(async ({ page }) => {
  await page.goto(url)
  await page.evaluate(async ({ baseUrl, storePath, tagsPath, sourcePath }) => {
    const store: Store = await import(storePath), tags: Fixture['tags'] = await import(tagsPath), source: Source = await import(sourcePath)
    const f: Fixture = {
      store, tags, source, bindings: { a: { root: '/projects/art', epoch: 'one' }, b: { root: '/projects/art', epoch: 'two' }, c: { root: '/projects/other', epoch: 'one' } },
      asset: null, assetCalls: 0, directoryCalls: 0,
      connect(accountId = 'account', endpoint = baseUrl) { source.publishEngineSource({ mode: 'remote', baseUrl: endpoint, instanceId: 'fixture', accountId, phase: 'ready' }) },
      async png(name, color = 'red') {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 2
        const ctx = canvas.getContext('2d')!; ctx.fillStyle = color; ctx.fillRect(0, 0, 2, 2)
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('canvas fixture failed')), 'image/png'))
        return new File([blob], name, { type: 'image/png' })
      },
      card(name, images) { return { id: crypto.randomUUID(), version: 0, kind: 'character', name, aliases: [], description: '', details: '', images,
        defaultImageId: images[0].id, archived: false } },
      async reason(action) { try { await action(); return null } catch (e) { return e instanceof Error ? e.message : String(e) } }
    }
    window.storageProbe = f
    Object.defineProperty(window, 'aether', { value: { engine: {
      async request(input: EngineRequestInput) {
        const session = input.query?.sessionId
        if (input.path !== '/workspace/directory' || input.method !== 'GET' || typeof session !== 'string' || !f.bindings[session]) throw Error('unexpected directory request')
        const binding = { ...f.bindings[session] }; f.directoryCalls++
        await f.directoryHook?.()
        if (JSON.stringify(input.expectedEngine) !== JSON.stringify(source.getExpectedEngine())) throw Error('引擎连接已变化')
        return { ok: true, data: { root: binding.root, bindingEpoch: binding.epoch, entries: [] } }
      },
      async readResultImage(input: EngineResultImageInput) {
        f.assetCalls++
        const a = f.asset
        if (JSON.stringify(input.expectedEngine) !== JSON.stringify(source.getExpectedEngine()) || input.sessionId !== 'a' || input.runId !== 'run' ||
          input.assetId !== a?.id || input.sha256 !== a.sha || input.size !== a.bytes.length || input.mimeType !== 'image/png') throw Error('生成原件缺失或 SHA 不符')
        return a.bytes
      }
    } } })
    f.connect()
  }, { baseUrl: endpoint, storePath: '/src/renderer/src/features/materials/material-store.ts', tagsPath: '/src/renderer/src/features/materials/material-tags.ts', sourcePath: '/src/renderer/src/core/engine/source.ts' })
})

test('真实绑定而非路径或收据授权；默认临时工作区共享独立默认库；epoch、账号、端点与在途连接变化失效', async ({ page }) => {
  const report = await page.evaluate(async () => {
    const f = window.storageProbe, { openMaterialScope: open, assertMaterialScope: check, listMaterialCards: list, prepareMaterialMedia: prepare, saveMaterialCard: save } = f.store
    const badHint = await f.reason(() => open('a', '/projects/other'))
    const scratchOne = `/data/work-home-${crypto.randomUUID()}`, scratchTwo = `/data/work-transfer-${crypto.randomUUID()}`
    f.bindings.scratchOne = { root: scratchOne, epoch: 'scratch:one' }
    f.bindings.scratchTwo = { root: scratchTwo, epoch: 'scratch:two' }
    const defaultA = await open('scratchOne', null, 'legacy'), defaultB = await open('scratchTwo', scratchTwo, 'legacy')
    const crossHintError = await f.reason(() => open('scratchOne', '/projects/art'))
    const defaultMismatchError = await f.reason(() => open('a', null))
    const emptyError = await f.reason(() => open('a', ''))
    const media = await prepare(await f.png('default-hero.png'), '正面')
    const savedDefault = await save(defaultA, f.card('默认主角', [media.media]), [media])
    const sharedDefaultCards = (await list(defaultB)).map(card => card.name)
    const a = await open('a', '/projects/art', 'legacy'), b = await open('b', '/projects/art', 'legacy')
    const projectCards = (await list(a)).map(card => card.name)
    const forged = await f.reason(() => list({ ...a, key: JSON.stringify(['', '/projects/other']) }))
    f.bindings.a = { root: '/projects/art', epoch: 'rebound' }
    const epochError = await f.reason(() => check(a))
    f.bindings.b = { root: '/projects/other', epoch: 'two' }
    const rootError = await f.reason(() => check(b))
    f.bindings.scratchOne = { root: '/projects/art', epoch: 'bound-now' }
    const scratchReboundError = await f.reason(() => check(defaultA))
    f.bindings.win = { root: 'D:\\Art\\', epoch: 'one' }
    const win = await open('win', 'd:/art', 'legacy')
    f.connect('another'); const accountError = await f.reason(() => list(win))
    const another = await open('win', 'D:/Art', 'legacy'); f.connect('another', 'https://another.invalid')
    const engineError = await f.reason(() => check(another))
    f.directoryHook = () => { f.directoryHook = undefined; f.connect('another', 'https://replacement.invalid') }
    const inFlight = await f.reason(() => open('a', '/projects/art'))
    return { a: a.key, b: b.key, defaultA: defaultA.key, defaultB: defaultB.key, defaultFlags: [defaultA.isDefault, defaultB.isDefault, a.isDefault],
      savedDefault: savedDefault.name, sharedDefaultCards, projectCards, win: win.key, another: another.key,
      badHint, crossHintError, defaultMismatchError, scratchReboundError, emptyError, forged, rootError, epochError, accountError, engineError, inFlight }
  })
  const key = (account: string, path: string): string => JSON.stringify([`remote:${endpoint}:account:${account}`, path])
  expect([report.a, report.b]).toEqual([key('account', '/projects/art'), key('account', '/projects/art')])
  expect([report.defaultA, report.defaultB]).toEqual([key('account', '__default__'), key('account', '__default__')])
  expect(report.defaultFlags).toEqual([true, true, false])
  expect(report.sharedDefaultCards).toEqual(['默认主角'])
  expect(report.projectCards).toEqual([])
  expect(report.win).toBe(key('account', 'd:/art')); expect(report.another).toBe(key('another', 'd:/art'))
  for (const error of [report.badHint, report.crossHintError, report.defaultMismatchError, report.scratchReboundError, report.forged, report.rootError, report.epochError]) expect(error).toContain('绑定')
  expect(report.emptyError).toContain('项目目录')
  for (const error of [report.accountError, report.engineError, report.inFlight]) expect(error).toContain('引擎连接')
})

test('不同工作区共享素材：并发编辑仅一方提交，名称别名抢占原子，旧版本不变，归档后禁选', async ({ page }) => {
  const report = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store, a = await s.openMaterialScope('a', '/projects/art'), b = await s.openMaterialScope('c', '/projects/other')
    const image = await s.prepareMaterialMedia(await f.png('face.png'), '正面')
    const draft = { ...f.card('　Ａlice　', [image.media]), aliases: ['女主'] }
    const saved = await s.saveMaterialCard(a, draft, [image])
    const race = await Promise.allSettled([s.saveMaterialCard(a, { ...saved, description: 'first' }), s.saveMaterialCard(b, { ...saved, description: 'second' })])
    const current = await s.getMaterialCard(b, saved.id), old = await s.getMaterialCard(a, saved.id, 1)
    const names = await Promise.allSettled([s.saveMaterialCard(a, { ...f.card('乙', [image.media]), aliases: ['Ｃｒｅｗ'] }),
      s.saveMaterialCard(b, f.card('crew', [image.media]))])
    const aliasError = await f.reason(() => s.saveMaterialCard(b, f.card('女主', [image.media])))
    const headingError = await f.reason(() => s.saveMaterialCard(a, { ...f.card('第三', [image.media]), aliases: ['ALICE'] }))
    const renamed = await s.saveMaterialCard(b, { ...current, name: '新角色', aliases: [] })
    const released = await s.saveMaterialCard(a, f.card('alice', [image.media]))
    const archived = await s.saveMaterialCard(a, { ...renamed, archived: true })
    const archivedError = await f.reason(() => s.getMaterialCard(b, archived.id)), pinnedArchiveError = await f.reason(() => s.getMaterialCard(a, archived.id, 1))
    const archivedClaim = await f.reason(() => s.saveMaterialCard(b, f.card('新角色', [image.media])))
    const cards = await s.listMaterialCards(b)
    return { saved: [saved.name, saved.version], edits: race.map(r => r.status).sort(), versionConflict: race.find(r => r.status === 'rejected')?.reason.message,
      current: current.version, old: [old.name, old.version, old.description], names: names.map(r => r.status).sort(), nameConflict: names.find(r => r.status === 'rejected')?.reason.message,
      aliasError, headingError, archiveVersion: archived.version, archivedError, pinnedArchiveError, archivedClaim, released: cards.some(c => c.id === released.id), hidden: !cards.some(c => c.id === archived.id) }
  })
  expect(report.saved).toEqual(['Alice', 1]); expect(report.edits).toEqual(['fulfilled', 'rejected']); expect(report.versionConflict).toContain('版本冲突')
  expect(report.current).toBe(2); expect(report.old).toEqual(['Alice', 1, '']); expect(report.names).toEqual(['fulfilled', 'rejected'])
  for (const e of [report.nameConflict, report.aliasError, report.headingError, report.archivedClaim]) expect(e).toContain('名称或别名')
  expect(report.archiveVersion).toBe(4); expect(report.archivedError).toContain('归档'); expect(report.pinnedArchiveError).toContain('归档'); expect(report.released).toBe(true); expect(report.hidden).toBe(true)
})

test('同 SHA 仅去重字节；图序、首选和各自来源固定，项目/账号间不可借用原件', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store
    const a = await s.openMaterialScope('a', '/projects/art', 'legacy'), b = await s.openMaterialScope('b', '/projects/art', 'legacy')
    const c = await s.openMaterialScope('c', '/projects/other', 'legacy')
    const origin = { sessionId: 'a', runId: 'run', assetId: 'asset-a', prompt: '日出' }, image = await f.png('view.png'), local = await s.prepareMaterialMedia(image, '本地图')
    const generated = await s.prepareMaterialMedia(image, '输出', origin)
    const draft = { ...f.card('场景', [generated.media, local.media]), kind: 'scene' as const, defaultImageId: local.media.id }
    const wrongSession = await f.reason(() => s.saveMaterialCard(b, draft, [generated, local]))
    const missing = await f.reason(() => s.saveMaterialCard(a, draft, [generated, local]))
    f.asset = { id: origin.assetId, sha: '0'.repeat(64), bytes: new Uint8Array(await image.arrayBuffer()) }
    const wrongOriginal = await f.reason(() => s.saveMaterialCard(a, draft, [generated, local])); f.asset.sha = local.media.sha256
    const saved = await s.saveMaterialCard(a, draft, [generated, local]); f.asset = null
    const copy = await s.getMaterialCard(b, draft.id), blob = await s.readMaterialBlob(b, copy.images[0])
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), n => n.toString(16).padStart(2, '0')).join('')
    const relabel = await s.saveMaterialCard(b, { ...saved, images: [{ ...local.media, label: '本地反面' }, generated.media], defaultImageId: generated.media.id })
    const foreign = await f.reason(() => s.readMaterialBlob(c, generated.media)), injected = await f.reason(() => s.saveMaterialCard(c, draft))
    const foreignList = await s.listMaterialCards(c)
    const other = await s.saveMaterialCard(c, { ...draft, images: [local.media], defaultImageId: local.media.id }, [local])
    const wrongLocator = { ...local.media, origin }
    const spoofed = await f.reason(() => s.readMaterialBlob(a, wrongLocator)), spoofedSave = await f.reason(() => s.saveMaterialCard(a, { ...relabel, images: [wrongLocator], defaultImageId: local.media.id }))
    f.connect('distinct-account'); const newAccount = await s.openMaterialScope('a', '/projects/art')
    const accountList = await s.listMaterialCards(newAccount), accountBlob = await f.reason(() => s.readMaterialBlob(newAccount, local.media))
    return { missing, wrongOriginal, wrongSession, foreign, injected, foreignLength: foreignList.length, other: other.version, spoofed, spoofedSave, accountBlob, accountCount: accountList.length,
      hash, expected: local.media.sha256, sameHash: generated.media.sha256 === local.media.sha256, distinct: generated.media.id !== local.media.id,
      before: copy.images.map(i => [i.label, i.origin?.prompt ?? null]), defaultBefore: copy.defaultImageId === copy.images[1].id,
      after: relabel.images.map(i => [i.label, i.origin?.prompt ?? null]), defaultAfter: relabel.defaultImageId === relabel.images[1].id, reads: f.assetCalls }
  })
  expect(r.wrongSession).toContain('原图的会话'); expect(r.missing).toContain('生成原件'); expect(r.wrongOriginal).toContain('SHA'); expect(r.reads).toBe(3)
  for (const error of [r.foreign, r.injected, r.spoofed, r.spoofedSave, r.accountBlob]) expect(error).toContain('原件缺失')
  expect([r.foreignLength, r.other, r.accountCount]).toEqual([0, 1, 0]); expect(r.hash).toBe(r.expected); expect(r.sameHash).toBe(true); expect(r.distinct).toBe(true)
  expect(r.before).toEqual([['输出', '日出'], ['本地图', null]]); expect(r.after).toEqual([['本地反面', null], ['输出', '日出']]); expect(r.defaultBefore && r.defaultAfter).toBe(true)
  // The same immutable bytes back two associations, not two exported origins.
  const byteCount = await page.evaluate(() => new Promise<number>((resolve, reject) => {
    const op = indexedDB.open('aether-project-materials')
    op.onerror = () => reject(op.error)
    op.onsuccess = () => { const request = op.result.transaction('bytes').objectStore('bytes').count(); request.onsuccess = () => { op.result.close(); resolve(request.result) }; request.onerror = () => reject(request.error) }
  }))
  expect(byteCount).toBe(2) // one digest in each of the two projects
})

test('旧卡按需复制到共享库，保留独立原件、来源和版本，不覆盖名称或别名，不跨端点或账号', async ({ page }) => {
  const report = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store
    const a = await s.openMaterialScope('a', '/projects/art'), c = await s.openMaterialScope('c', '/projects/other')
    const legacy = s.forMaterialLibrary(a, 'legacy'), secondReader = await s.openMaterialScope('b', '/projects/art', 'legacy')
    const origin = { sessionId: 'a', runId: 'run', assetId: 'original', prompt: '原场景' }
    const file = await f.png('original.png'), generated = await s.prepareMaterialMedia(file, '正面', origin)
    f.asset = { id: origin.assetId, sha: generated.media.sha256, bytes: new Uint8Array(await file.arrayBuffer()) }
    const old = await s.saveMaterialCard(legacy, { ...f.card('旧场景', [generated.media]), aliases: ['庭院'], description: '原始描述' }, [generated])
    f.asset = null
    const other = await s.prepareMaterialMedia(await f.png('other.png', 'blue'))
    const occupied = await s.saveMaterialCard(c, { ...f.card(old.name, [other.media]), aliases: ['占用别名'] }, [other])
    const before = await s.listMaterialCards(c)
    const conflict = await f.reason(() => s.copyMaterialToShared(secondReader, old.id, old.version, old.name, old.aliases))
    const aliasConflict = await f.reason(() => s.copyMaterialToShared(secondReader, old.id, old.version, '新场景', occupied.aliases))
    const copied = await s.copyMaterialToShared(secondReader, old.id, old.version, '新场景', old.aliases)
    const fromShared = await s.getMaterialCard(c, copied.id)
    const bytes = [...new Uint8Array(await (await s.readMaterialBlob(c, fromShared.images[0])).arrayBuffer())]
    const oldAfter = await s.getMaterialCard(legacy, old.id)
    const foreignLegacy = await s.listMaterialCards(s.forMaterialLibrary(c, 'legacy'))
    const names = (await s.listMaterialCards(c)).map(card => card.id).sort()
    f.connect('another'); const otherAccount = await s.openMaterialScope('c', '/projects/other')
    const accountCount = (await s.listMaterialCards(otherAccount)).length
    f.connect('account', 'https://other-engine.invalid'); const otherEndpoint = await s.openMaterialScope('c', '/projects/other')
    const endpointCount = (await s.listMaterialCards(otherEndpoint)).length
    return { before: before.map(card => card.id), occupied: occupied.id, names, old, oldAfter, copied, fromShared, bytes,
      expectedBytes: [...new Uint8Array(await file.arrayBuffer())], conflict, aliasConflict, foreignLegacy, accountCount, endpointCount, calls: f.assetCalls,
      keys: [a.key === c.key, a.projectKey !== c.projectKey, legacy.key === a.projectKey] }
  })
  expect(report.keys).toEqual([true, true, true])
  expect(report.before).toEqual([report.occupied])
  expect(report.conflict).toContain('名称或别名'); expect(report.aliasConflict).toContain('名称或别名')
  expect(report.names).toEqual([report.occupied, report.copied.id].sort())
  expect(report.copied.id).not.toBe(report.old.id)
  expect(report.fromShared).toEqual({ ...report.old, id: report.copied.id, name: '新场景', version: 1 })
  expect(report.bytes).toEqual(report.expectedBytes)
  expect(report.oldAfter).toEqual(report.old)
  expect(report.foreignLegacy).toEqual([])
  expect([report.accountCount, report.endpointCount, report.calls]).toEqual([0, 0, 1])
})

test('独立标签库：旧版整卡保存不丢标签，跨工作区共用，版本与授权隔离', async ({ page }) => {
  const report = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store, t = f.tags
    const a = await s.openMaterialScope('a', '/projects/art'), b = await s.openMaterialScope('c', '/projects/other')
    const media = await s.prepareMaterialMedia(await f.png('night-port.png'))
    const card = await s.saveMaterialCard(a, f.card('港口仓库', [media.media]), [media])
    const created = await t.saveSharedMaterialTags(a, card, 0, [' 夜景 ', 'ＡＰＮＧ', 'apng', '待审核'])
    const legacyEdit = { ...card, name: '旧版改名', version: card.version + 1 }
    // Reproduce the old client's write: rebuild only legacy fields, then replace
    // both head and version. It never opens the independently stored tag database.
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('aether-project-materials', 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction(['heads', 'versions'], 'readwrite'), row = { project: a.key, card: legacyEdit }
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); reject(tx.error) }
        tx.objectStore('heads').put(row)
        tx.objectStore('versions').add(row)
      }
    })
    const afterLegacy = await t.readMaterialTagCatalogue(b, [legacyEdit])
    const concurrent = await Promise.allSettled([
      t.saveMaterialTags(a, card.id, created.revision, ['中式']),
      t.saveMaterialTags(b, card.id, created.revision, ['夜景'])
    ])
    const originalCard = await s.getMaterialCard(a, card.id) as MaterialCard & { tags?: unknown }
    const legacyScope = s.forMaterialLibrary(a, 'legacy')
    const legacyError = await f.reason(() => t.readMaterialTagCatalogue(legacyScope, []))
    f.connect('other-account')
    const accountError = await f.reason(() => t.readMaterialTagCatalogue(b, [legacyEdit]))
    const otherAccount = await s.openMaterialScope('a', '/projects/art')
    const accountCatalogue = await t.readMaterialTagCatalogue(otherAccount, [legacyEdit])
    return { afterLegacy: afterLegacy[card.id], concurrent: concurrent.map(r => r.status).sort(), legacyError, accountError, accountCatalogue,
      originalCard, revision: created.revision }
  })
  expect(report.afterLegacy.labels).toEqual(['APNG', '夜景', '待审核'])
  expect(report.afterLegacy.revision).toBe(1)
  expect(report.concurrent).toEqual(['fulfilled', 'rejected'])
  expect(report.originalCard.tags).toBeUndefined()
  expect(report.originalCard.version).toBe(2)
  expect(report.legacyError).toContain('仅用于共享素材库')
  expect(report.accountError).toContain('引擎连接')
  expect(report.accountCatalogue[report.originalCard.id]?.labels).toEqual([])
  expect(report.accountCatalogue[report.originalCard.id]?.revision).toBe(0)
})

test('拒绝错 SHA、缺失字节和无效卡字段；6 类素材、图片与音频类型、大小和上限生效', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store, a = await s.openMaterialScope('a', '/projects/art'), original = await s.prepareMaterialMedia(await f.png('a.png'))
    const other = await s.prepareMaterialMedia(await f.png('b.png', 'blue')), m = original.media, draft = f.card('角', [m])
    const errors: Record<string, string | null> = {}
    const invalid: Record<string, Partial<MaterialCard>> = { empty: { images: [] }, many: { images: Array.from({ length: 13 }, () => m) },
      duplicateId: { images: [m, m] }, default: { defaultImageId: 'absent' }, label: { images: [{ ...m, label: 'x'.repeat(81) }] },
      details: { details: 'x'.repeat(901) }, description: { description: 'x'.repeat(2001) }, aliases: { aliases: ['Ａ', 'a'] }, illegal: { aliases: ['＠bad'] },
      id: { id: 'not-uuid' }, kind: { kind: 'unknown' as MaterialCard['kind'] }, voiceMime: { voice: m } }
    for (const [name, patch] of Object.entries(invalid)) errors[name] = await f.reason(() => s.saveMaterialCard(a, { ...draft, ...patch }, [original]))
    const falseMedia = { ...m, sha256: other.media.sha256 }
    errors.hash = await f.reason(() => s.saveMaterialCard(a, { ...draft, images: [falseMedia] }, [{ media: falseMedia, blob: original.blob }]))
    errors.missing = await f.reason(() => s.saveMaterialCard(a, draft))
    errors.type = await f.reason(() => s.prepareMaterialMedia(new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' })))
    errors.sniff = await f.reason(() => s.prepareMaterialMedia(new File(['<svg/>'], 'false.png', { type: 'image/png' })))
    errors.size = await f.reason(() => s.prepareMaterialMedia(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' })))
    // 8-bit mono PCM; use actual decodable audio, not arbitrary bytes named .wav.
    const wav = new Uint8Array(44 + 80), view = new DataView(wav.buffer), ascii = (pos: number, str: string) => wav.set(new TextEncoder().encode(str), pos)
    ascii(0, 'RIFF'); view.setUint32(4, wav.length - 8, true); ascii(8, 'WAVEfmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 8000, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true); ascii(36, 'data'); view.setUint32(40, 80, true); wav.fill(128, 44)
    const voice = await s.prepareMaterialMedia(new File([wav], 'voice.wav', { type: 'audio/x-wav' }))
    const saved = await s.saveMaterialCard(a, { ...draft, kind: 'product', description: 'x'.repeat(2000), voice: voice.media, voiceId: 'chosen-voice' }, [original, voice])
    const styleCard = await s.saveMaterialCard(a, { ...f.card('赛博霓虹', [m]), kind: 'style' }, [original])
    const otherCard = await s.saveMaterialCard(a, { ...f.card('参考色调', [m]), kind: 'other' }, [original])
    return { errors, voiceType: (await s.readMaterialBlob(a, saved.voice!)).type, version: saved.version, voiceId: saved.voiceId, kinds: [saved.kind, styleCard.kind, otherCard.kind] }
  })
  const checks = { empty: '1–12', many: '1–12', duplicateId: '标识不能重复', default: '首选图', label: '80', details: '900', description: '2000',
    aliases: '不能重复', illegal: '不能含 @', id: '标识', kind: '类型', voiceMime: '可播放', hash: '校验', missing: '缺失', type: '支持', sniff: '格式', size: '20 MiB' }
  for (const [name, error] of Object.entries(checks)) expect(r.errors[name], name).toContain(error)
  expect([r.voiceType, r.version, r.voiceId]).toEqual(['audio/wav', 1, 'chosen-voice'])
  expect(r.kinds).toEqual(['product', 'style', 'other'])
})

test('失败写入不留下媒体或名称；同大小的损坏原件也不能按键冒充正确字节', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store, a = await s.openMaterialScope('a', '/projects/art')
    const first = await s.prepareMaterialMedia(await f.png('first.png')), later = await s.prepareMaterialMedia(await f.png('later.png', 'blue'))
    const draft = f.card('道具', [first.media, later.media])
    const partial = await f.reason(() => s.saveMaterialCard(a, draft, [first]))
    const leaked = await f.reason(() => s.readMaterialBlob(a, first.media)), heads = await s.listMaterialCards(a)
    const saved = await s.saveMaterialCard(a, draft, [first, later])
    // Simulate local storage corruption, not an import: keep the address, MIME
    // and length unchanged so checking only IndexedDB metadata would pass.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const op = indexedDB.open('aether-project-materials'); op.onsuccess = () => resolve(op.result); op.onerror = () => reject(op.error)
    })
    const key = [a.key, first.media.sha256], damaged = new Uint8Array(await first.blob.arrayBuffer()); damaged[damaged.length - 1] ^= 1
    const damage = (remove: boolean) => new Promise<void>((resolve, reject) => {
      const tx = db.transaction('bytes', 'readwrite'), bytes = tx.objectStore('bytes')
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error)
      if (remove) bytes.delete(key); else bytes.put(new Blob([damaged], { type: first.media.mime }), key)
    })
    try {
      await damage(false)
      const badBytes = await f.reason(() => s.readMaterialBlob(a, first.media))
      await damage(true)
      const absent = await f.reason(() => s.saveMaterialCard(a, { ...saved, name: '新名' }))
      const retained = await s.getMaterialCard(a, saved.id)
      return { partial, leaked, heads: heads.length, badBytes, absent, retained: [retained.version, retained.name] }
    } finally { db.close() }
  })
  for (const error of [r.partial, r.leaked, r.badBytes, r.absent]) expect(error).toContain('原件缺失')
  expect(r.heads).toBe(0); expect(r.retained).toEqual([1, '道具'])
})

test('并发授权仅合并在途查询、不缓存成功；变更绑定后不交出读完的卡', async ({ page }) => {
  const report = await page.evaluate(async () => {
    const f = window.storageProbe, s = f.store, a = await s.openMaterialScope('a', '/projects/art')
    const before = f.directoryCalls
    await Promise.all(Array.from({ length: 12 }, () => s.assertMaterialScope(a)))
    const after = f.directoryCalls; await s.assertMaterialScope(a)
    const afterNext = f.directoryCalls
    const pending = await s.prepareMaterialMedia(await f.png('yellow.png', 'yellow')), saved = await s.saveMaterialCard(a, f.card('Yellow', [pending.media]), [pending])
    // Verification before the IDB operation sees the old binding; its completion
    // must obtain a new receipt instead of releasing a stale card into the UI.
    f.directoryHook = () => { f.directoryHook = undefined; f.bindings.a = { root: '/projects/unbound', epoch: 'gone' } }
    const result = await f.reason(() => s.getMaterialCard(a, saved.id))
    return { simultaneous: after - before, subsequent: afterNext - after, result }
  })
  expect(report).toEqual({ simultaneous: 1, subsequent: 1, result: '素材库的工作区绑定已变化，请重新打开。' })
})
