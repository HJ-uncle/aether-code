/** Project materials in next-turn queues: scoped byte snapshots, exact retries and numbering after merges. No Electron, IDB or real HTTP. */
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import type { EngineQueueGateway } from '../src/main/next-turn-engine-gateway'
import { assertFrozenQueueRequest, freezeQueueRequest } from '../src/main/next-turn-admission-protocol'
import { stripOriginalDeliveryGuidance } from '../src/shared/delivery-fallback-contract'
import { prepareRemoteChatBody } from '../src/main/engine/remote-workspace'
import type { NextTurnQueueEnvelope, NextTurnQueueScope, QueueAttachmentReceipt } from '../src/shared/next-turn-queue'
import { assertQueueEnvelope } from '../src/shared/next-turn-queue-state'
import { DEFAULT_MATERIAL_SCOPE_KEY, SHARED_MATERIAL_SCOPE_KEY, type MaterialReceipt, MATERIAL_MAX_FILE_BYTES, withMaterialBindings } from '../src/shared/project-material-contract'
import { mergeQueueAttachmentReferences } from '../src/shared/queue-attachment-references'
import type { SessionQueueDraft } from '../src/shared/session-next-turn-api'
import type { buildAgentMentionMessage as BuildMessage } from '../src/renderer/src/features/conversation/shared/agent-references'
import type { userMessageDraft as UserDraft } from '../src/renderer/src/features/conversation/shared/mention-context'
import type { queueEntryDraft as EntryDraft } from '../src/renderer/src/core/engine/session-queue-entry'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVQIHWP4DwABAQEAG7buVgAAAABJRU5ErkJggg==', 'base64')
const sha256 = createHash('sha256').update(png).digest('hex')
const project = '/fixture/project', target = { mode: 'remote' as const, baseUrl: 'https://queue.invalid', accountId: 'queue-account', instanceId: 'fixture' }
const scope: NextTurnQueueScope = { owner: 'work', taskId: 'work-material-queue', tenantId: 't', namespace: { id: 'n', generation: 'one' },
  source: { mode: target.mode, endpoint: target.baseUrl, accountId: target.accountId } }
const predecessor = { runId: 'previous', attemptId: 'attempt', version: 1 }
// These POSIX fixture paths are already canonical, just as the material store supplies them.
const materialProjectKey = (storageKey: string, root: string) => JSON.stringify([storageKey, root])
const resources: SessionQueueDraft['resources'] = { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' } }
const material = (id: string, name: string, extra: Partial<MaterialReceipt> = {}): MaterialReceipt => ({ projectKey: materialProjectKey(engineStorageKey(target), project),
  materialId: `card-${id}`, imageId: `view-${id}`, name, description: `描述-${name}`, view: '正面', kind: 'character', version: 1, sha256, ...extra })
type InputFile = SessionQueueDraft['attachments'][number]
const upload = (id: string, material?: MaterialReceipt): InputFile => ({ attachmentId: `logical-${id}`, path: `.ae/attachments/upload-${id}.png`,
  name: '原图.png', type: 'image/png', size: png.byteLength, ...(material ? { material } : {}) })
const submission = (attachments: InputFile[]): SessionQueueDraft => ({ draft: { text: '按参考图绘制', revision: 1, mentions: [] },
  thinking: { kind: 'inherit' }, model: { kind: 'engine-default' }, resources, attachments })
const receipt = (id: string, material?: MaterialReceipt): QueueAttachmentReceipt => ({ scope, kind: 'remote-session', path: `.ae/attachments/next-turn-${id}.png`,
  name: '原图.png', mime: 'image/png', bytes: png.byteLength, sha256, attachmentId: `logical-${id}`, referenceLabel: '图1', receiptId: `receipt-${id}`, ...(material ? { material } : {}) })
const envelope = (attachments: QueueAttachmentReceipt[]): NextTurnQueueEnvelope => ({ draft: submission([]).draft, model: { kind: 'engine-default' }, resources,
  thinking: { kind: 'inherit' }, memory: { kind: 'inherit' }, agent: { primaryAgentId: null, collaborators: [] }, security: { policy: 'engine-session' },
  workspace: { kind: 'remote-session', identity: project }, attachments })

let Gateway: new (port: unknown) => EngineQueueGateway
let buildAgentMentionMessage: typeof BuildMessage, userMessageDraft: typeof UserDraft, queueEntryDraft: typeof EntryDraft
// Production defaults import Electron. Replace only those defaults; the gateway, admission protocol and remote sanitizer are real.
test.beforeAll(async ({}, info) => {
  const root = resolve(__dirname, '..'), out = info.outputPath('material-queue.cjs')
  mkdirSync(dirname(out), { recursive: true })
  await build({ stdin: { resolveDir: root, loader: 'ts', contents: `
    export { EngineQueueGateway } from './src/main/next-turn-engine-gateway'
    export { buildAgentMentionMessage } from './src/renderer/src/features/conversation/shared/agent-references'
    export { userMessageDraft } from './src/renderer/src/features/conversation/shared/mention-context'
    export { queueEntryDraft } from './src/renderer/src/core/engine/session-queue-entry'` }, outfile: out, bundle: true, format: 'cjs', platform: 'node',
    alias: { '@shared': resolve(root, 'src/shared'), '@renderer': resolve(root, 'src/renderer/src') }, external: ['electron', 'react', '@napi-rs/canvas'],
    plugins: [{ name: 'queue-host-ports', setup(builder) {
      builder.onLoad({ filter: /[/\\]engine[/\\]host\.ts$/ }, () => ({ contents: 'export const engineHost = {}' }))
      builder.onLoad({ filter: /[/\\]fs[/\\]file-service\.ts$/ }, () => ({ contents: 'export const MAX_BINARY_BYTES = 32 * 1024 * 1024; export function assertAllowed(){ throw Error("unexpected default host read") }' }))
    } }] })
  const tools = createRequire(__filename)(out)
  Gateway = tools.EngineQueueGateway; buildAgentMentionMessage = tools.buildAgentMentionMessage
  userMessageDraft = tools.userMessageDraft; queueEntryDraft = tools.queueEntryDraft
})

function fixture() {
  const state = { root: project, epoch: 'binding-v1', primary: project, directoryReads: 0, rebindAfterDownload: '', requireBinding: true }
  const files = new Map<string, Buffer>(), posts: string[] = [], downloads: string[] = []
  const signal = new AbortController().signal
  const gateway = new Gateway({ snapshot: () => ({ ...target, phase: 'ready' }), signal: () => signal, headers: async () => ({}),
    fetch: async (input: string, init: RequestInit) => {
      const url = new URL(input)
      if (url.pathname === '/api/v1/chat' && init.method === 'POST') { posts.push(String(init.body)); return new Response(null) }
      if (url.pathname !== '/api/v1/workspace/file/download') throw new Error(`Unexpected queue fetch: ${url.pathname}`)
      expect(url.searchParams.get('sessionId')).toBe(scope.taskId)
      if (state.requireBinding) {
        expect(url.searchParams.get('expectedRoot')).toBe(state.root); expect(url.searchParams.get('bindingEpoch')).toBe(state.epoch)
      } else expect(url.searchParams.has('expectedRoot') || url.searchParams.has('bindingEpoch')).toBe(false)
      const path = url.searchParams.get('path')!; downloads.push(path)
      const bytes = files.get(path)
      if (state.rebindAfterDownload === path) { state.epoch += '-changed'; state.rebindAfterDownload = '' }
      return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 })
    },
    request: async ({ path, body, query }: { path: string; body?: { path: string; sessionId: string; encoding: string; content: string; bindingEpoch?: string; expectedRoot?: string }; query?: Record<string, string> }) => {
      if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, sessionId: scope.taskId, tenantId: scope.tenantId, namespace: scope.namespace,
        predecessor, root: { ...predecessor, status: 'succeeded', workspacePaths: state.primary ? [state.primary] : [] },
        transport: { runLifetime: 'durable', toolProfile: 'general', subagentProtocol: 2 } } }
      if (path === '/workspace/directory') {
        expect(query).toEqual({ sessionId: scope.taskId, path: '.' }); state.directoryReads++
        return { ok: true, data: { root: state.root, bindingEpoch: state.epoch, entries: [] } }
      }
      if (path === '/workspace/file' && body) {
        expect(body).toMatchObject({ sessionId: scope.taskId, encoding: 'base64' })
        if (state.requireBinding) expect(body).toMatchObject({ expectedRoot: state.root, bindingEpoch: state.epoch })
        files.set(body.path, Buffer.from(body.content, 'base64')); return { ok: true, data: {} }
      }
      throw new Error(`Unexpected queue request: ${path}`)
    },
    remoteBody: async (body: Record<string, unknown>, context: Parameters<typeof prepareRemoteChatBody>[1]) => {
      const real = globalThis.fetch
      globalThis.fetch = async input => {
        const url = new URL(String(input)); expect(url.pathname).toBe('/api/v1/chat/runs'); expect(url.searchParams.get('sessionId')).toBe(scope.taskId)
        return Response.json({ code: 0, data: { runs: [{ workspacePaths: state.primary ? [state.primary] : [] }] } })
      }
      try { return await prepareRemoteChatBody(body, context) } finally { globalThis.fetch = real }
    } })
  return { gateway, state, files, posts, downloads, signal }
}

test('入队保留同字节的不同素材、独立路径和当时的版本；历史与精确重试不重新查卡', async () => {
  const f = fixture(), first = material('alice', '阿青'), second = material('statue', '雕像', { kind: 'object', view: '侧面', version: 3 })
  const input = submission([upload('ordinary'), upload('first', first), upload('second', second)])
  input.attachments.forEach(file => { file.referenceLabel = '图9'; f.files.set(file.path, png) })
  const last = input.attachments[2]
  input.draft = { revision: 2, text: `查看 @${last.path}`, mentions: [{ source: 'file', origin: 'attachment', attachmentId: last.attachmentId,
    displayText: '图3', path: last.path, textOffset: '查看 '.length }] }
  const selected = structuredClone([first, second])
  try {
    const pending = await f.gateway.envelope(scope, input), stored: NextTurnQueueEnvelope = JSON.parse(JSON.stringify(pending))
    first.name = '改名后的阿青'; first.version++; first.description = '新描述'; second.view = '另一面'
    for (const file of input.attachments) f.files.delete(file.path)
    expect(stored.attachments.map(file => file.material)).toEqual([undefined, ...selected])
    expect(stored.attachments.map(file => file.attachmentId)).toEqual(input.attachments.map(file => file.attachmentId))
    expect(new Set(stored.attachments.map(file => file.path)).size).toBe(3)
    for (const file of stored.attachments) { expect(f.files.get(file.path)).toEqual(png); expect(file.sha256).toBe(sha256) }
    const restored = queueEntryDraft({ id: 'q', phase: 'pending', revision: 1, createdAt: 1, updatedAt: 1, envelope: stored })
    expect(restored.attachments.map(file => file.material)).toEqual([undefined, ...selected])
    const body = await f.gateway.prepare(scope, stored, await f.gateway.context(scope)), message = String(body.message)
    expect(message).toContain('图2='); expect(message).toContain('图3='); expect(message).not.toContain('图1=')
    for (const card of selected) for (const text of [card.name, card.description, card.view]) expect(message).toContain(text)
    expect(message).not.toContain(first.name); expect(message).not.toContain(second.view)
    expect(message.indexOf('图3=')).toBeLessThan(message.indexOf('<!--aether-refs:'))
    expect(userMessageDraft(message).mentions).toEqual(stored.draft.mentions)
    expect(body.attachments).toEqual(stored.attachments.map(file => ({ name: file.path, type: file.mime, displayName: file.name, size: file.bytes,
      attachmentId: file.attachmentId, referenceLabel: file.referenceLabel })))
    for (const hidden of [project, target.accountId, target.baseUrl, first.materialId, second.imageId, 'projectKey']) expect(message).not.toContain(hidden)
    const frozen = freezeQueueRequest(scope, body, 1, predecessor), wire = assertFrozenQueueRequest(scope, frozen)
    await f.gateway.submit(scope, wire, f.signal, stored)
    const snapshot = stored.attachments[2]
    f.files.set(snapshot.path, Buffer.alloc(snapshot.bytes, 0xff))
    await expect(f.gateway.submit(scope, wire, f.signal, stored)).rejects.toThrow(/素材附件丢失或已改变/)
    expect(f.posts).toEqual([wire])
    f.files.set(snapshot.path, png); await f.gateway.submit(scope, wire, f.signal, stored)
    expect(f.posts).toEqual([wire, wire]); expect(assertFrozenQueueRequest(scope, frozen)).toBe(wire)
    // A rebind to the same path still invalidates an in-flight byte verification.
    f.state.rebindAfterDownload = snapshot.path
    await expect(f.gateway.submit(scope, wire, f.signal, stored)).rejects.toThrow(/绑定版本/)
    f.state.root = '/fixture/rebound'
    await expect(f.gateway.submit(scope, wire, f.signal, stored)).rejects.toThrow(/工作区/)
    expect(f.posts).toHaveLength(2)
  } finally { f.gateway.close() }
})

test('素材冻结拒绝跨账号、端点、项目、动态换根、缺失工作区和字节不符；不写快照、不提交', async () => {
  const f = fixture(), original = upload('selected', material('a', '阿青'))
  f.files.set(original.path, png)
  try {
    for (const projectKey of [materialProjectKey(engineStorageKey(target), '/fixture/elsewhere'),
      materialProjectKey(engineStorageKey(target), SHARED_MATERIAL_SCOPE_KEY),
      materialProjectKey(engineStorageKey({ ...target, accountId: 'other-account' }), project),
      materialProjectKey(engineStorageKey({ ...target, baseUrl: 'https://elsewhere.invalid' }), project)]) {
      await expect(f.gateway.envelope(scope, submission([{ ...original, material: { ...original.material!, projectKey } }]))).rejects.toThrow(/工作区|账号|引擎/)
    }
    f.state.primary = ''; await expect(f.gateway.envelope(scope, submission([original]))).rejects.toThrow(/工作区/); f.state.primary = project
    f.state.root = '/fixture/other'; await expect(f.gateway.envelope(scope, submission([original]))).rejects.toThrow(/工作区/); f.state.root = project
    await expect(f.gateway.envelope(scope, submission([{ ...original, material: { ...original.material!, sha256: '1'.repeat(64) } }]))).rejects.toThrow(/SHA-256/)
    await expect(f.gateway.envelope(scope, submission([{ ...original, material: { ...original.material!, debug: 'unknown' } } as InputFile]))).rejects.toThrow(/unsupported field/)
    for (const path of [original.path, original.path.replace(/\//g, '\\')]) {
      await expect(f.gateway.envelope(scope, submission([original, { ...original, attachmentId: 'other', path }]))).rejects.toThrow(/独立/)
    }
    expect([...f.files.keys()]).toEqual([original.path]); expect(f.posts).toEqual([])
  } finally { f.gateway.close() }
})

test('本地素材只读所选项目；原件和队列内副本分开，附件路径不泄露项目根', async ({}, info) => {
  const localRoot = info.outputPath('project'), other = info.outputPath('another-project')
  await Promise.all([mkdir(localRoot, { recursive: true }), mkdir(other, { recursive: true })])
  const local = { ...scope, source: { mode: 'embedded' as const, endpoint: '', accountId: null } }
  const signal = new AbortController().signal, posts: string[] = []
  const gateway = new Gateway({ snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:1000', phase: 'ready', instanceId: 'local' }),
    allowed: (name: string) => name, signal: () => signal, headers: async () => ({}),
    fetch: async (url: string, init: RequestInit) => { expect(new URL(url).pathname).toBe('/api/v1/chat'); posts.push(String(init.body)); return new Response(null) },
    request: async ({ path }: { path: string }) => {
      if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, sessionId: local.taskId, tenantId: local.tenantId,
        namespace: local.namespace, predecessor, root: { ...predecessor, status: 'succeeded', workspacePaths: [localRoot, other] },
        transport: { runLifetime: 'durable', toolProfile: 'general', subagentProtocol: 2 } } }
      if (path === '/workspace/directory') return { ok: true, data: { root: localRoot, bindingEpoch: 'local-v1' } }
      throw new Error(path)
    } })
  const slash = localRoot.replace(/\\/g, '/'), rootKey = process.platform === 'win32' ? slash.toLowerCase() : slash
  const file = upload('local', material('a', '阿青', { projectKey: JSON.stringify(['', rootKey]) }))
  file.path = join(localRoot, 'upload.png')
  const outside = join(other, 'upload.png'); await Promise.all([writeFile(file.path, png), writeFile(outside, png)])
  try {
    await expect(gateway.envelope(local, submission([{ ...file, path: outside }]))).rejects.toThrow(/固定工作区/)
    await expect(gateway.envelope(local, submission([file, { ...file, attachmentId: 'other-id', path: 'upload.png' }]))).rejects.toThrow(/独立/)
    const draft = submission([file]); draft.draft = { text: `@${file.path}`, revision: 1, mentions: [{ source: 'file', origin: 'attachment',
      attachmentId: file.attachmentId, path: file.path, displayText: '图1', textOffset: 0 }] }
    const frozen = await gateway.envelope(local, draft), [staged] = frozen.attachments
    expect(await readFile(join(localRoot, staged.path))).toEqual(png)
    await writeFile(file.path, Buffer.alloc(png.length, 0xee))
    const body = await gateway.prepare(local, frozen, await gateway.context(local))
    expect(body.attachments).toEqual([{ name: staged.path, type: 'image/png', displayName: file.name, size: png.length, attachmentId: file.attachmentId, referenceLabel: '图1' }])
    expect(String(body.message)).toContain(staged.path); expect(String(body.message)).not.toContain(localRoot)
    const wire = assertFrozenQueueRequest(local, freezeQueueRequest(local, body, 1, predecessor))
    await gateway.submit(local, wire, signal, frozen)
    await writeFile(join(localRoot, staged.path), Buffer.alloc(png.length, 0xff))
    await expect(gateway.submit(local, wire, signal, frozen)).rejects.toThrow(/素材附件丢失或已改变/)
    expect(posts).toEqual([wire])
  } finally { gateway.close() }
})

test('本地队列从原会话暂存区冻结图片；拒绝过期绑定和缺失的普通项目文件', async ({}, info) => {
  const localRoot = info.outputPath('project')
  await mkdir(localRoot, { recursive: true })
  const local = { ...scope, source: { mode: 'embedded' as const, endpoint: '', accountId: null } }
  const original = upload('session-fallback')
  let root = localRoot, epoch = 'local-v1', rebindOnRead = false, directoryReads = 0, downloads = 0
  const signal = new AbortController().signal
  const gateway = new Gateway({ snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:1000', phase: 'ready', instanceId: 'local' }),
    allowed: (name: string) => name, signal: () => signal, headers: async () => ({}),
    fetch: async (input: string) => {
      const url = new URL(input)
      expect(url.pathname).toBe('/api/v1/workspace/file/download')
      expect(Object.fromEntries(url.searchParams)).toEqual({ sessionId: local.taskId, path: original.path, expectedRoot: localRoot, bindingEpoch: epoch })
      downloads++
      if (rebindOnRead) epoch = 'local-v2'
      return new Response(Uint8Array.from(png))
    },
    request: async ({ path, query }: { path: string; query?: Record<string, string> }) => {
      if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, sessionId: local.taskId, tenantId: local.tenantId,
        namespace: local.namespace, predecessor, root: { ...predecessor, status: 'succeeded', workspacePaths: [localRoot] },
        transport: { runLifetime: 'durable', toolProfile: 'general', subagentProtocol: 2 } } }
      if (path === '/workspace/directory') {
        expect(query).toEqual({ sessionId: local.taskId, path: '.' }); directoryReads++
        return { ok: true, data: { root, bindingEpoch: epoch } }
      }
      throw new Error(path)
    } })
  try {
    await expect(gateway.envelope(local, submission([{ ...original, path: 'missing.png' }]))).rejects.toMatchObject({ code: 'ENOENT' })
    expect({ directoryReads, downloads }).toEqual({ directoryReads: 0, downloads: 0 })
    const [staged] = (await gateway.envelope(local, submission([original]))).attachments
    expect(staged).toMatchObject({ kind: 'local-workspace', scope: local, sha256, attachmentId: original.attachmentId })
    expect(staged.path).toMatch(/^\.ae\/attachments\/next-turn-.*\.png$/)
    await expect(readFile(join(localRoot, staged.path))).resolves.toEqual(png)
    await expect(readFile(join(localRoot, original.path))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(downloads).toBe(1)

    root = info.outputPath('other-project')
    await expect(gateway.envelope(local, submission([original]))).rejects.toThrow(/工作区或绑定版本/)
    expect(downloads).toBe(1)
    root = localRoot; rebindOnRead = true
    await expect(gateway.envelope(local, submission([original]))).rejects.toThrow(/工作区或绑定版本/)
    expect(downloads).toBe(2)
  } finally { gateway.close() }
})

test('日记保留封闭字段白名单、容量及原作用域检查；素材不能冒充另一逻辑附件', () => {
  const photo = receipt('a', material('a', '阿青'))
  const check = (file: unknown) => assertQueueEnvelope({ ...envelope([]), attachments: [file] }, scope)
  expect(() => check(photo)).not.toThrow()
  for (const patch of [{ extra: 'field' }, { version: 0 }, { kind: 'voice' }, { sha256: '1'.repeat(64) }, { description: 'x'.repeat(2049) },
    { imageId: '' }, { projectKey: '{' }, { projectKey: JSON.stringify(['', project, 'extra']) }])
    expect(() => check({ ...photo, material: { ...photo.material, ...patch } })).toThrow()
  for (const patch of [{ attachmentId: '' }, { bytes: 0 }, { bytes: MATERIAL_MAX_FILE_BYTES + 1 }, { mime: 'text/html' }, { path: '../cross.png' },
    { unexpected: 'field' }, { scope: { ...scope, taskId: 'other' } }]) expect(() => check({ ...photo, ...patch })).toThrow()
  const other = receipt('other')
  for (const collision of [{ ...other, attachmentId: photo.attachmentId }, { ...other, path: photo.path }])
    expect(() => assertQueueEnvelope(envelope([photo, collision]), scope)).toThrow(/独立/)
})

test('合并按最终真实附件次序重编号；相同逻辑附件仅相同素材快照可复用', () => {
  const a = receipt('a', material('a', '角色甲')), b = receipt('b', material('b', '街道', { kind: 'scene' })), ordinary = receipt('plain')
  const duplicate = { ...a, path: '.ae/attachments/another-snapshot.png', receiptId: 'duplicate-a', material: { ...a.material! } }
  const draft = { revision: 1, text: `@${duplicate.path}`, mentions: [{ source: 'file' as const, origin: 'attachment' as const, path: duplicate.path,
    attachmentId: a.attachmentId, displayText: '图1', textOffset: 0 }] }
  const merged = mergeQueueAttachmentReferences(draft, [ordinary, b, a, duplicate])
  expect(merged.attachments.map(file => [file.attachmentId, file.referenceLabel])).toEqual([['logical-plain', '图1'], ['logical-b', '图2'], ['logical-a', '图3']])
  expect(merged.draft.mentions[0]).toMatchObject({ path: a.path, attachmentId: a.attachmentId, displayText: '图3' })
  const message = withMaterialBindings(buildAgentMentionMessage(merged.draft.text, merged.draft.mentions).message, merged.attachments)
  expect(message).toMatch(/图2=[^\n]*街道/); expect(message).toMatch(/图3=[^\n]*角色甲/); expect(message).not.toContain('图1=')
  assertQueueEnvelope({ ...envelope(merged.attachments), draft: merged.draft }, scope)
  for (const conflicting of [undefined, b.material, { ...a.material!, version: 2 }, { ...a.material!, name: '改名' }, { ...a.material!, view: '反面' }])
    expect(() => mergeQueueAttachmentReferences(draft, [a, { ...duplicate, material: conflicting }])).toThrow(/素材快照/)
})

test('默认临时工作区的素材消费收据可入队，且不能用于绑定项目', async () => {
  const f = fixture(), scratchRoot = `/fixture/scratch/work-${'11111111-2222-3333-4444-555555555555'}`
  f.state.primary = ''; f.state.root = scratchRoot; f.state.epoch = 'scratch:default-v1'
  const defaultKey = materialProjectKey(engineStorageKey(target), DEFAULT_MATERIAL_SCOPE_KEY)
  const defaultCard = material('default-hero', '默认主角', { projectKey: defaultKey })
  const projectCard = material('project-hero', '项目主角')
  const scratchFile = upload('scratch-card', defaultCard)
  f.files.set(scratchFile.path, png)
  try {
    // A project-scoped receipt must be rejected inside a default scratch session.
    await expect(f.gateway.envelope(scope, submission([upload('wrong-project', projectCard)]))).rejects.toThrow(/工作区/)
    const pending = await f.gateway.envelope(scope, submission([scratchFile]))
    expect(pending.workspace).toEqual({ kind: 'remote-session', identity: 'session:' + scope.taskId })
    expect(pending.attachments[0].material).toEqual(defaultCard)
    const body = await f.gateway.prepare(scope, pending, await f.gateway.context(scope))
    expect(String(body.message)).toContain('图1=默认主角')
    const wire = assertFrozenQueueRequest(scope, freezeQueueRequest(scope, body, 1, predecessor))
    await f.gateway.submit(scope, wire, f.signal, pending)
    expect(f.posts).toEqual([wire])
    // Rebinding the scratch session to a bound project invalidates the default-library receipt.
    f.state.root = project; f.state.epoch = 'bound-project-v1'
    await expect(f.gateway.submit(scope, wire, f.signal, pending)).rejects.toThrow(/工作区|绑定版本/)
    expect(f.posts).toHaveLength(1)
  } finally { f.gateway.close() }
})

test('未选素材的旧队列首次派发添加交付指导，历史重试保持冻结请求', async () => {
  const f = fixture(), legacy = receipt('legacy')
  f.state.requireBinding = false; f.files.set(legacy.path, png)
  try {
    const original = envelope([legacy]); original.draft = { text: '  原有正文  ', revision: 3, mentions: [] }
    const oldBody = { sessionId: scope.taskId, message: '原有正文', workspacePaths: [project], attachments: [{ name: legacy.path, type: legacy.mime,
      displayName: legacy.name, size: legacy.bytes, attachmentId: legacy.attachmentId, referenceLabel: legacy.referenceLabel }] }
    const frozen = freezeQueueRequest(scope, oldBody, 1, predecessor)
    const body = await f.gateway.prepare(scope, original, await f.gateway.context(scope))
    expect(body.message).toContain('<!--aether-delivery:v1-->')
    expect({ ...body, message: stripOriginalDeliveryGuidance(String(body.message)) }).toEqual(oldBody)
    expect(freezeQueueRequest(scope, body, 1, predecessor).bodyDigest).not.toBe(frozen.bodyDigest)
    const wire = assertFrozenQueueRequest(scope, frozen)
    expect(JSON.parse(wire)).toMatchObject({ ...oldBody, admission: { bodyDigest: frozen.bodyDigest } })
    await f.gateway.submit(scope, wire, f.signal, original)
    expect(f.posts).toEqual([wire]); expect(f.state.directoryReads).toBe(0); expect(f.downloads).toEqual([legacy.path])
  } finally { f.gateway.close() }
})
