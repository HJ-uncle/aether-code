/** Only the remote engine is substituted. Bindings come from the real project picker;
 * file reads and chat history can return only what this desktop actually submitted. */
import { randomUUID } from 'node:crypto'
import { createServer, request as forward, type ServerResponse } from 'node:http'
import type { RootRun } from '../../src/shared/root-run'
import { ResourceSettingsFixture, resourceModel, resourceToken, type ResourceReceipt } from './resource-settings'

// Deliberately identical basenames: a folder display name is not a project identity.
export const projectA = '/fixture/first/story', projectB = '/fixture/second/story'
export const replyText = '已收到本轮参考图。'
const json = (res: ServerResponse, data: unknown, status = 200): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ code: status, message: status === 200 ? 'ok' : 'Fixture request rejected', data }))
}
interface Upload { sessionId: string; root: string; path: string; bytes: Buffer; mime: string }
interface WireAttachment { name: string; type?: string; referenceLabel?: string }
const wireAttachment = (item: unknown): item is WireAttachment =>
  typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string'

export function materialEngine() {
  const bindings = new Map<string, string>(), uploads: Upload[] = [], chats: ResourceReceipt['body'][] = [], errors: string[] = []
  const apiKey = randomUUID()
  const epoch = (id: string): string => bindings.has(id) ? `binding-${id}` : `scratch:${id}`
  const rootOf = (id: string): string => bindings.get(id) ?? `/fixture/scratch/${id}`
  function acceptChat(body: ResourceReceipt['body'], res: ServerResponse) {
    const { sessionId, message } = body
    if (typeof sessionId !== 'string' || typeof message !== 'string') throw Error('Chat lost its Work session')
    chats.push(body)
    const at = Date.now(), id = randomUUID()
    const run: RootRun = { schemaVersion: 1, runId: id, attemptId: `attempt-${id}`, sessionId, turnId: `turn-${id}`,
      userMessageId: `user-${id}`, assistantMessageId: `assistant-${id}`, seq: 1, version: 1, status: 'running',
      modelId: resourceModel, workspacePaths: bindings.has(sessionId) ? [rootOf(sessionId)] : [], pending: [], createdAt: at, startedAt: at, updatedAt: at }
    const user = { role: 'user', id: run.userMessageId, conversationId: run.turnId, createdAt: at, content: message,
      metadata: { rootRunId: id, attachments: Array.isArray(body.attachments) ? body.attachments.filter(wireAttachment) : [] } }
    const assistant = { role: 'assistant', id: run.assistantMessageId, conversationId: run.turnId, createdAt: at + 1,
      content: replyText, metadata: { rootRunId: id } }
    const finished: RootRun = { ...run, version: 2, status: 'succeeded', finishedAt: at + 1, updatedAt: at + 1 }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    ;[{ run }, { userMessage: user }, { content: replyText }, { run: finished }].forEach((event, i) => res.write(`id: ${id}:${i + 1}\ndata: ${JSON.stringify(event)}\n\n`))
    res.end('data: [DONE]\n\n')
    return { user, assistant, run: finished }
  }
  const turns = new Map<string, ReturnType<typeof acceptChat>>()
  const bootstrap = new ResourceSettingsFixture({ handleRequest({ path, method, query, body }, res) {
    const route = path.replace(/^\/api\/v1\//, ''), id = query.sessionId ?? '', root = rootOf(id)
    const turn = turns.get(id), run = turn?.run ?? null, runs = run ? [run] : [], rows = turn ? [turn.user, turn.assistant] : []
    if (route === 'workspace/bind' && method === 'POST') {
      const { sessionId, workspaceRoot } = body
      if (typeof sessionId !== 'string' || workspaceRoot !== projectA && workspaceRoot !== projectB) throw Error('Unexpected project binding')
      bindings.set(sessionId, workspaceRoot)
      json(res, { workspaceRoot, bindingEpoch: epoch(sessionId), contractVersion: 2 })
    } else if (route === 'workspace/directory') json(res, { root, bindingEpoch: epoch(id), entries: [] })
    else if (route.startsWith('workspace/file/') && method === 'GET') {
      if ((query.expectedRoot && query.expectedRoot !== root) || (query.bindingEpoch && query.bindingEpoch !== epoch(id))) throw Error('Stale file binding')
      const file = uploads.find(item => item.root === root && (item.path === query.path || `${root}/${item.path}` === query.path))
      if (!file) { json(res, null, 404); return true }
      if (route === 'workspace/file/info') json(res, { workspacePath: `${root}/${file.path}`, size: file.bytes.length, isDirectory: false })
      else if (route === 'workspace/file/content') json(res, { content: file.bytes.toString('base64'), encoding: 'base64', isBinary: true,
        totalSize: file.bytes.length, root, bindingEpoch: epoch(id) })
      else if (route === 'workspace/file/download' || route === 'workspace/file/thumbnail') {
        // Our tiny PNG already fits the preview; its IHDR and body both came from the upload.
        res.writeHead(200, { 'content-type': file.mime, 'content-length': file.bytes.length,
          'x-image-width': file.bytes.readUInt32BE(16), 'x-image-height': file.bytes.readUInt32BE(20) }).end(file.bytes)
      } else return false
    } else if (route === 'chat' && method === 'POST') turns.set(String(body.sessionId), acceptChat(body, res))
    else if (route === 'chat/admission/context') json(res, { protocolVersion: 1, tenantId: 'materials', sessionId: id,
      namespace: { id: 'materials', generation: 'one' }, transport: { toolProfile: id.startsWith('work-') ? 'general' : 'code', runLifetime: 'durable', subagentProtocol: 2 },
      root: run, predecessor: run ? { runId: run.runId, attemptId: run.attemptId, version: run.version } : null })
    else if (route === 'chat/admission/receipt') json(res, { protocolVersion: 1, status: 'absent', namespace: body.namespace, sessionId: body.sessionId, requestKey: body.requestKey })
    else if (/^chat\/runs\/[^/]+\/output-metrics$/.test(route) && method === 'PUT') {
      const runId = decodeURIComponent(route.split('/')[2] ?? '')
      const targetTurn = [...turns.values()].find(item => item.run.runId === runId)
      if (!targetTurn) { json(res, null, 404); return true }
      json(res, { run: targetTurn.run })
    }
    else if (route === 'conversation/sessions') json(res, [...turns].map(([sessionId, t]) => ({ sessionId, title: t.user.content, lastAt: t.run.updatedAt, messageCount: 2 })))
    else if (/^sessions\/[^/]+\/binding$/.test(route)) json(res, { started: turns.has(route.split('/')[1]), agentId: null, metadata: null, agent: null })
    else if (route === 'utility/chat' && method === 'POST') json(res, { text: '参考图确认' })
    else if (turn && route === 'chat/snapshot') json(res, { schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: true,
      history: rows, projection: [], run, runs, subagentRuns: [], todos: [], changes: [], commandJobs: [] })
    else if (turn && route === 'chat/status') json(res, { running: false, finished: true, run, lastEventId: null })
    else if (turn && route === 'chat/runs') json(res, { runs })
    else if (turn && route === 'conversation/history') json(res, rows)
    else if (turn && route === 'conversation/display') json(res, { schemaVersion: 1, grouping: 'root', messages: rows,
      turns: [{ userMessageId: turn.user.id, conversationId: turn.user.conversationId, preview: turn.user.content, createdAt: turn.user.createdAt }],
      loadedTurnIds: [turn.user.id], revision: turn.run.runId, mutationRevision: 'one', backend: 'jsonl', completeness: 'complete' })
    else return false
    return true
  } })

  // The shared engine's JSON hook does not expose raw multipart bytes. Keep its normal
  // handshake, models and session bootstrap; intercept only the binary upload before it.
  const server = createServer((req, res) => { void (async () => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname.startsWith('/api/') && (req.headers['x-aether-instance-token'] !== resourceToken || req.headers['x-api-key'] !== apiKey)) {
      json(res, null, 401); return
    }
    if (url.pathname !== '/api/v1/workspace/upload' || req.method !== 'POST') {
      const upstream = forward({ hostname: '127.0.0.1', port: new URL(bootstrap.origin).port, method: req.method,
        path: url.pathname + url.search, headers: req.headers }, reply => { res.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(res) })
      upstream.on('error', () => { if (!res.headersSent) json(res, null, 502); else res.end() })
      req.pipe(upstream); return
    }
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const form = await new Request('http://127.0.0.1/upload', { method: 'POST', headers: { 'content-type': String(req.headers['content-type']) },
      body: Uint8Array.from(Buffer.concat(chunks)) }).formData()
    const blob = form.get('file'), sessionId = form.get('sessionId'), path = form.get('path')
    if (!blob || typeof blob === 'string' || typeof path !== 'string' || typeof sessionId !== 'string'
      || form.get('expectedRoot') !== rootOf(sessionId) || form.get('bindingEpoch') !== epoch(sessionId)) throw Error('Upload lost its workspace binding')
    const bytes = Buffer.from(await blob.arrayBuffer())
    uploads.push({ sessionId, root: rootOf(sessionId), path, bytes, mime: blob.type }); json(res, { path, size: bytes.length })
  })().catch(cause => { errors.push(String(cause)); if (!res.headersSent) json(res, null, 500); else res.end() }) })
  return { bindings, uploads, chats, get errors() { return [...errors, ...bootstrap.errors] },
    async start() {
      await bootstrap.start()
      await new Promise<void>((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
      const address = server.address(); if (!address || typeof address === 'string') throw Error('No fixture port')
      const origin = `http://127.0.0.1:${address.port}`
      return { origin, env: { AETHER_IDE_REMOTE_INSTANCE_TOKEN: resourceToken, AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL: origin,
        AETHER_IDE_REMOTE_AUTH_URL: origin, AETHER_IDE_REMOTE_API_KEY: apiKey } }
    },
    async close() {
      server.closeAllConnections()
      try { if (server.listening) await new Promise<void>(ok => server.close(() => ok())) } finally { await bootstrap.close() }
    } }
}
