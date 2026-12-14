/** Real, isolated engine + Electron media scale baseline. Never reads a user profile.
 * node scripts/diagnostics/media-session-scale-probe.mjs --prepare-only --images 4 --videos 1 --audio 1
 * node scripts/diagnostics/media-session-scale-probe.mjs --images 4 --videos 1 --audio 1 --samples 1
 * --images/--videos/--audio accept 0..2000; --canvas-nodes requests 1..2000, matching
 * the real MAX_CANVAS_NODES=2000. --output must be under
 * .e2e-tmp/media-session-scale. "Cold" is a new Electron/engine process and empty
 * thumbnail/cache directory; OS file caches are NOT flushed. No concurrency changes.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createCanvas } from '@napi-rs/canvas'

const exec = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const base = path.join(root, '.e2e-tmp/media-session-scale'), engineDist = path.join(root, '.e2e-tmp/thumbnail-baseline/engine-dist')
const modelId = 'media-session-scale-fixture', sessionId = 'work-media-session-scale'
const args = new Map()
let requested, fixture, resume, workspace, profile, state, token, report, appRoot
const inside = file => {
  const target = path.resolve(file), relative = path.relative(base, target)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Output must be a child of .e2e-tmp/media-session-scale')
  return target
}
const json = (file, data) => fs.writeFileSync(inside(file), JSON.stringify(data, null, 2))
const save = () => json(path.join(fixture, args.get('report-name') ?? 'report.json'), report)
const reportFile = () => path.join(fixture, args.get('report-name') ?? 'report.json')
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const quantile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)] : null
const summary = values => ({ count: values.length, p50Ms: quantile(values, .5), p95Ms: quantile(values, .95), maxMs: values.length ? Math.max(...values) : null })
let manifest, provider, engine, engineClosed, engineStartedAt, app, page, port, origin
let launchSequence = 0, mediaLifecycle = 'idle', currentPhase = 'launch'
function setupCanvasOverview(snapshot) {
  const viewport = document.querySelector('[data-testid="ai-canvas-viewport"]')
  const world = viewport?.querySelector('.session-canvas__world')
  if (!viewport || !world) throw new Error('Canvas overview requires the real viewport and world')
  const elements = new Map([...world.querySelectorAll('[data-node-id]')].map(element => [element.dataset.nodeId, element]))
  const nodes = snapshot.board.nodes
  if (nodes.some(node => elements.get(node.id)?.dataset.canvasLod !== '0')) throw new Error('LOD0 overview requires every real card to use the compact appearance')
  const bounds = viewport.getBoundingClientRect()
  const canvas = document.createElement('canvas')
  canvas.hidden = true
  canvas.dataset.testid = 'canvas-drag-lod0-overview'
  canvas.setAttribute('aria-hidden', 'true')
  Object.assign(canvas.style, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '3' })
  viewport.append(canvas)
  const styles = new Map(nodes.map(node => {
    const style = getComputedStyle(elements.get(node.id))
    return [node.id, { background: style.backgroundColor, accent: style.outlineColor }]
  }))
  const state = {
    canvas, world, nodes, elements, styles,
    links: [...world.querySelectorAll('[data-canvas-edge]')].map(element => new Path2D(element.getAttribute('d'))),
    size: { width: bounds.width, height: bounds.height },
    accent: styles.get(nodes[0].id).accent,
    muted: getComputedStyle(world.querySelector('[data-canvas-edge]') ?? viewport).stroke,
    lastPaintedNodes: 0, maxPaintedNodes: 0
  }
  window.__mediaScaleCanvasOverviewState = state
  window.__mediaScalePaintCanvasOverview = live => {
    const active = live?.kind === 'nodes' && nodes.length === live.origins.size &&
      nodes.every(node => elements.get(node.id)?.dataset.canvasLod === '0')
    window.__mediaScaleCanvasOverviewActive = active
    if (!active) { canvas.hidden = true; world.style.visibility = ''; return false }
    const matrix = new DOMMatrix(getComputedStyle(world).transform)
    const dpr = window.devicePixelRatio || 1
    const width = Math.max(1, Math.ceil(state.size.width * dpr)), height = Math.max(1, Math.ceil(state.size.height * dpr))
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
    canvas.style.width = `${state.size.width}px`; canvas.style.height = `${state.size.height}px`; canvas.hidden = false
    world.style.visibility = 'hidden'
    const context = canvas.getContext('2d')
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    context.clearRect(0, 0, state.size.width, state.size.height)
    const point = node => {
      const origin = live.origins.get(node.id)
      return origin ? { x: node.x + live.delta.x, y: node.y + live.delta.y } : node
    }
    context.save(); context.translate(matrix.e, matrix.f); context.scale(matrix.a, matrix.a)
    context.translate(live.delta.x, live.delta.y)
    context.strokeStyle = state.muted; context.globalAlpha = .65; context.lineWidth = 1.5
    for (const link of state.links) context.stroke(link)
    context.restore(); context.globalAlpha = 1
    for (const node of nodes) {
      const at = point(node), style = styles.get(node.id)
      const x = matrix.e + at.x * matrix.a, y = matrix.f + at.y * matrix.a
      const width = node.width * matrix.a, height = node.height * matrix.a
      context.fillStyle = style.background
      context.fillRect(x, y, width, height)
      context.strokeStyle = style.accent
      context.lineWidth = 1
      context.strokeRect(x + .5, y + .5, Math.max(0, width - 1), Math.max(0, height - 1))
    }
    state.lastPaintedNodes = nodes.length
    state.maxPaintedNodes = Math.max(state.maxPaintedNodes, nodes.length)
    return true
  }
}
const canvasWrites = [], canvasWriteWaiters = []
function waitForCanvasWrite(after, minimumBytes) {
  const pending = { after, minimumBytes, resolve: null, timer: null }
  const promise = new Promise((resolve, reject) => {
    pending.resolve = resolve
    pending.timer = setTimeout(() => {
      const index = canvasWriteWaiters.indexOf(pending)
      if (index >= 0) canvasWriteWaiters.splice(index, 1)
      reject(new Error('No complete canvas snapshot became durable within 8000ms'))
    }, 8000)
  })
  canvasWriteWaiters.push(pending)
  for (const write of canvasWrites) {
    if (write.operation === 'write-durable' && write.at >= after && write.serializedBytes >= minimumBytes) {
      clearTimeout(pending.timer)
      canvasWriteWaiters.splice(canvasWriteWaiters.indexOf(pending), 1)
      pending.resolve(write)
      break
    }
  }
  return promise
}
function recordCanvasWrite(line) {
  try {
    const write = JSON.parse(line.slice(line.indexOf('{')))
    canvasWrites.push(write)
    for (let index = canvasWriteWaiters.length - 1; index >= 0; index--) {
      const waiter = canvasWriteWaiters[index]
      if (write.operation !== 'write-durable' || write.at < waiter.after || write.serializedBytes < waiter.minimumBytes) continue
      clearTimeout(waiter.timer)
      canvasWriteWaiters.splice(index, 1)
      waiter.resolve(write)
    }
  } catch (error) {
    report.errors.push(`Invalid canvas write diagnostic event: ${String(error)}`)
  }
}
const markMediaLifecycle = stage => { mediaLifecycle = stage }
const mediaEventContext = () => ({ at: new Date().toISOString(), launch: launchSequence, lifecycle: mediaLifecycle, phase: currentPhase })
const mediaRequests = new WeakMap()
let mediaRequestSequence = 0
const mediaRequestId = request => {
  let state = mediaRequests.get(request)
  if (!state) { state = { id: `media-${++mediaRequestSequence}` }; mediaRequests.set(request, state) }
  return state
}
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ENCRYPTION|ELECTRON_|NODE_OPTIONS|^AETHER_|^DATA_DIR$|^MEMORY_|^HISTORY_|^WORKSPACE_|^SKILLS_|^MCP_|^LLM_|^AUTH_|^OSM_|^QA_|^LOG_|^OPENAI_|^ANTHROPIC_|^DEEPSEEK_|^DEFAULT_SECURITY_MODE$|^ENABLE_LONG_TERM_MEMORY$|^MAX_ITERATIONS$/i.test(key)))
const headers = () => ({ 'content-type': 'application/json', 'x-aether-instance-token': token, 'x-aether-tool-profile': 'general', 'x-aether-subagent-protocol': '2', 'x-aether-run-lifetime': 'durable' })
async function api(endpoint, method = 'GET', body) {
  let response
  try {
    response = await fetch(origin + '/api/v1' + endpoint, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(300000) })
  } catch (error) {
    throw new Error(`${method} ${endpoint} failed before a response: ${String(error)}`)
  }
  const text = await response.text()
  // /chat streams SSE. Reading only the headers would start the next batch while
  // the previous one is still running; consume the stream through its real end.
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    if (!response.ok) throw new Error(`${method} ${endpoint}: ${response.status} ${text.slice(0, 500)}`)
    return { eventStreamConsumed: true }
  }
  let data
  try { data = JSON.parse(text) } catch { throw new Error(`${method} ${endpoint}: ${response.status} non-JSON ${text.slice(0, 300)}`) }
  if (!response.ok || data.code !== 200) throw new Error(`${method} ${endpoint}: ${response.status} ${JSON.stringify(data).slice(0, 1000)}`)
  return data.data
}
export function publicationCapacityPlan(totalNodes, videos, audio) {
  const mediaNodes = videos + audio
  const imageNodes = Math.floor((totalNodes - mediaNodes) / 5) * 5
  if (imageNodes < 5 || imageNodes + mediaNodes > 2000) throw new Error('The fixture needs at least five image nodes and must fit the real media nodes within 2000')
  return { imageNodes, mediaNodes, images: imageNodes / 5 * 4, paddingNotes: totalNodes - imageNodes - mediaNodes }
}
export function renderFixtureImage(index, generated = false) {
  const canvas = createCanvas(640, 480), ctx = canvas.getContext('2d')
  ctx.fillStyle = `hsl(${index * 47 % 360},60%,82%)`; ctx.fillRect(0, 0, 640, 480)
  for (let n = 0; n < 42; n++) { ctx.fillStyle = `hsl(${(index * 73 + n * 43) % 360},65%,${20 + n % 45}%)`; ctx.fillRect((n * 83 + index * 37) % 640, (n * 59 + index * 17) % 480, 30 + n % 100, 25 + n % 70) }
  if (generated) { ctx.fillStyle = '#ffffff'; ctx.fillRect(350, 24, 240, 65); ctx.fillStyle = '#111111'; ctx.fillText('GENERATED', 365, 64) }
  ctx.fillStyle = '#101010'; ctx.font = '28px sans-serif'; ctx.fillText(`UNIQUE IMAGE ${index} ${hash(String(index)).slice(0, 20)}`, 18, 440)
  const bytes = canvas.toBuffer('image/png'); canvas.width = canvas.height = 1
  return bytes
}
export function capacityExpectation(requestedNodes, persistedNodes, mountedNodes, omittedText, mediaNodes = 0) {
  const omittedImages = Number(/(\d+)\s+张图/.exec(omittedText)?.[1] ?? 0)
  const omittedMedia = Number(/(\d+)\s+份媒体/.exec(omittedText)?.[1] ?? 0)
  const omitted = omittedImages + omittedMedia
  const maximum = 2000, expectedPersistedNodes = Math.min(maximum, requestedNodes + mediaNodes), expectedOmitted = Math.max(0, requestedNodes + mediaNodes - maximum)
  const expectedOmittedMedia = Math.min(mediaNodes, expectedOmitted), expectedOmittedImages = expectedOmitted - expectedOmittedMedia
  return {
    requestedNodes, persistedNodes, mountedNodes, omitted, omittedImages, omittedMedia, maximum,
    expectedPersistedNodes, expectedOmitted, expectedOmittedImages, expectedOmittedMedia,
    passed: persistedNodes === expectedPersistedNodes && mountedNodes > 0 && mountedNodes <= persistedNodes &&
      omitted === expectedOmitted && omittedImages === expectedOmittedImages && omittedMedia === expectedOmittedMedia
  }
}
function ffmpeg() {
  if (process.env.AETHER_FFMPEG_PATH && process.env.AETHER_FFPROBE_PATH && fs.existsSync(process.env.AETHER_FFMPEG_PATH) && fs.existsSync(process.env.AETHER_FFPROBE_PATH)) return { ffmpeg: process.env.AETHER_FFMPEG_PATH, ffprobe: process.env.AETHER_FFPROBE_PATH }
  const cache = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'mh/cache-v2/runtime')
  if (cache && fs.existsSync(cache)) for (const entry of fs.readdirSync(cache)) {
    const ff = path.join(cache, entry, 'media/ffmpeg.exe'), fp = path.join(cache, entry, 'media/ffprobe.exe')
    if (fs.existsSync(ff) && fs.existsSync(fp)) return { ffmpeg: ff, ffprobe: fp }
  }
  return null
}
async function prepare() {
  const bins = ffmpeg()
  manifest = { schemaVersion: 1, requested, images: [], videos: [], audio: [], ffmpeg: bins ?? { available: false, reason: 'FFmpeg/FFprobe not found; requested MP4/WAV were not generated or counted as passed.' }, preparedAt: new Date().toISOString() }
  const started = performance.now()
  for (let index = 0; index < requested.images; index++) {
    const bytes = renderFixtureImage(index)
    const name = `reference-${String(index).padStart(4, '0')}.png`; fs.writeFileSync(path.join(workspace, name), bytes)
    manifest.images.push({ name, bytes: bytes.length, sha256: hash(bytes) })
    if ((index + 1) % 50 === 0) console.log(JSON.stringify({ preparedImages: index + 1 }))
  }
  if ((requested.videos || requested.audio) && !bins) {
    manifest.capabilityMissing = 'FFmpeg unavailable: no video/audio fixture generated.'
  } else if (bins) {
    const encoders = (await exec(bins.ffmpeg, ['-hide_banner', '-encoders'], { windowsHide: true })).stdout
    const largeMedia = requested.largeMedia
    const codec = /\blibx264\b/.test(encoders) ? ['-c:v', 'libx264', '-preset', 'ultrafast', ...(largeMedia ? ['-b:v', '4M'] : ['-crf', '28'])] : ['-c:v', 'h264_mf', '-b:v', largeMedia ? '4M' : '500k']
    const frameDirectory = path.join(fixture, 'video-frames'); fs.mkdirSync(frameDirectory, { recursive: true })
    for (let index = 0; index < requested.videos; index++) {
      const name = `clip-${String(index).padStart(4, '0')}.mp4`, target = path.join(workspace, name)
      if (largeMedia) {
        await exec(bins.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=960x540:rate=30:duration=20`, '-f', 'lavfi', '-i', `sine=frequency=${300 + index}:sample_rate=44100:duration=20`, '-vf', `hue=h=${index * 37 % 360},noise=alls=8:allf=t+u`, ...codec, '-c:a', 'aac', '-b:a', '128k', '-shortest', '-pix_fmt', 'yuv420p', target], { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 })
      } else {
        // Real heterogeneous frames, without platform font/drawtext dependencies.
        for (let frameIndex = 0; frameIndex < 12; frameIndex++) {
          const canvas = createCanvas(320, 240), ctx = canvas.getContext('2d')
          ctx.fillStyle = `hsl(${(index * 67 + frameIndex * 4) % 360},65%,65%)`; ctx.fillRect(0, 0, 320, 240)
          ctx.fillStyle = '#ffffff'; ctx.fillRect(20 + frameIndex * 20, 30 + index % 80, 45, 45)
          ctx.fillStyle = '#101010'; ctx.font = '20px sans-serif'; ctx.fillText(`${index}:${frameIndex}`, 20, 210)
          fs.writeFileSync(path.join(frameDirectory, `clip-${index}-${frameIndex}.png`), canvas.toBuffer('image/png')); canvas.width = canvas.height = 1
        }
        await exec(bins.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-framerate', '12', '-i', path.join(frameDirectory, `clip-${index}-%d.png`), '-f', 'lavfi', '-i', `sine=frequency=${300 + index}:duration=1`, ...codec, '-c:a', 'aac', '-shortest', '-pix_fmt', 'yuv420p', target], { windowsHide: true, timeout: 120000 })
      }
      const bytes = fs.readFileSync(target); manifest.videos.push({ name, bytes: bytes.length, sha256: hash(bytes) })
      if ((index + 1) % 10 === 0) console.log(JSON.stringify({ preparedVideos: index + 1, bytes: manifest.videos.reduce((sum, item) => sum + item.bytes, 0) }))
    }
    for (let index = 0; index < requested.audio; index++) {
      const name = `tone-${String(index).padStart(4, '0')}.wav`, target = path.join(workspace, name)
      const duration = largeMedia ? 60 : 1
      await exec(bins.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${400 + index}:sample_rate=${largeMedia ? 44100 : 16000}:duration=${duration}`, '-c:a', 'pcm_s16le', target], { windowsHide: true, timeout: 120000 })
      const bytes = fs.readFileSync(target); manifest.audio.push({ name, bytes: bytes.length, sha256: hash(bytes) })
    }
  }
  manifest.imageHashesUnique = new Set(manifest.images.map(item => item.sha256)).size === manifest.images.length
  manifest.prepareMs = performance.now() - started
  json(path.join(fixture, 'manifest.json'), manifest)
  if (!manifest.imageHashesUnique) throw new Error('Image SHA collision or duplicate fixture')
  console.log(JSON.stringify({ prepared: true, fixture, images: manifest.images.length, videos: manifest.videos.length, audio: manifest.audio.length, prepareMs: manifest.prepareMs }))
}
async function startProvider() {
  const uniqueOutputs = manifest.images.map((item, index) => ({ name: `generated-${index}.png`, bytes: renderFixtureImage(index, true) }))
  provider = createServer((request, response) => {
    const url = request.url ?? ''
    if (url.startsWith('/chat/') || url.startsWith('/fal/')) console.log(JSON.stringify({ providerRequest: request.method, url }))
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const respond = (data, type = 'application/json') => response.writeHead(200, { 'content-type': type, ...(Buffer.isBuffer(data) ? { 'content-length': data.length } : {}) }).end(Buffer.isBuffer(data) ? data : JSON.stringify(data))
      if (url === '/v1/images/edits') {
        // Do not infer output identity from multipart order: each request carries
        // its unique output index in the prompt.
        const text = body.toString('latin1'), match = text.match(/name="prompt"\r\n\r\n([^\r]*)/)
        const index = match && /SCALE_OUTPUT_(\d+)/.exec(match[1]) ? Number(RegExp.$1) : providerOutputs++ % Math.max(1, uniqueOutputs.length)
        const output = uniqueOutputs[index]
        if (!output) { response.writeHead(400).end('Missing unique image fixture'); return }
        respond({ data: [{ b64_json: output.bytes.toString('base64') }] })
        return
      }
      const publishMedia = url === '/chat/chat/completions' && (manifest.videos.length > 0 || manifest.audio.length > 0)
      const mediaIndex = (kind, text) => {
        const match = new RegExp(`SCALE_${kind.toUpperCase()}_(\\d+)`).exec(text)
        return match ? Number(match[1]) : 0
      }
      if (publishMedia) {
        const payload = JSON.parse(body.toString('utf8') || '{}')
        const messages = [...payload.messages ?? []]
        if (!payload.stream && !payload.tools?.length) {
          // Auto-compaction uses the non-streaming OpenAI response shape. It must
          // not be mistaken for the next media-generation turn.
          respond({ id: 'media-scale-compaction', object: 'chat.completion', model: payload.model, choices: [{ index: 0, message: { role: 'assistant', content: '<summary>Isolated media fixture preparation. Earlier generated media remain persisted in the session.</summary>' }, finish_reason: 'stop' }] })
          return
        }
        const latestUserIndex = messages.findLastIndex(message => message.role === 'user')
        const tool = messages.slice(latestUserIndex + 1).find(message => message.role === 'tool')
        let delta = { role: 'assistant', content: tool ? `Media ${tool.content}` : 'Fixture ready.' }, finishReason = 'stop'
        if (!tool) {
          const user = JSON.stringify(messages[latestUserIndex]?.content ?? '')
          const video = /SCALE_VIDEO_\d+/.test(user), index = mediaIndex(video ? 'VIDEO' : 'AUDIO', user)
          delta = { role: 'assistant', tool_calls: [{ index: 0, id: `call-${video ? 'video' : 'audio'}-${index}`, type: 'function', function: { name: video ? 'generate_video' : 'generate_music', arguments: JSON.stringify(video ? { prompt: user, duration: '20s' } : { prompt: user, lyrics: '[Instrumental]', duration: '60s' }) } }] }
          finishReason = 'tool_calls'
        }
        const chunk = { id: 'media-scale-chat', model: payload.model, choices: [{ index: 0, delta, finish_reason: finishReason }] }
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
        return
      }
      const queued = url.match(/^\/fal\/(.+)$/)
      if (request.method === 'POST' && queued && !url.startsWith('/fal/status/') && !url.startsWith('/fal/result/')) {
        const text = body.toString('utf8'), video = url.includes('text-to-video') || url.includes('comfy/minimax-h3'), index = mediaIndex(video ? 'VIDEO' : 'AUDIO', text)
        const base = `http://127.0.0.1:${provider.address().port}`
        console.log(JSON.stringify({ providerMediaKind: video ? 'video' : 'audio', index, probeRevision: 'media-kind-from-endpoint' }))
        const kind = video ? 'video' : 'audio'
        respond({ request_id: `scale-${kind}-${index}`, status: 'COMPLETED', status_url: `${base}/fal/status/${kind}-${index}`, response_url: `${base}/fal/result/${kind}-${index}` })
        return
      }
      const status = url.match(/^\/fal\/status\/(video|audio)-(\d+)$/)
      if (status) { respond({ status: 'COMPLETED' }); return }
      const result = url.match(/^\/fal\/result\/(video|audio)-(\d+)$/)
      if (result) {
        const [, kind, index] = result
        respond({ [kind]: { url: `http://127.0.0.1:${provider.address().port}/fal/files/${kind}-${index}`, content_type: kind === 'video' ? 'video/mp4' : 'audio/wav' } })
        return
      }
      const file = url.match(/^\/fal\/files\/(video|audio)-(\d+)$/)
      if (file) {
        const item = manifest[file[1] === 'video' ? 'videos' : 'audio'][Number(file[2])]
        if (!item) { response.writeHead(404).end(); return }
        respond(fs.readFileSync(path.join(workspace, item.name)), file[1] === 'video' ? 'video/mp4' : 'audio/wav')
        return
      }
      response.writeHead(404).end()
    })
  })
  let providerOutputs = 0
  await new Promise((done, fail) => { provider.once('error', fail); provider.listen(0, '127.0.0.1', done) })
  return `http://127.0.0.1:${provider.address().port}/v1`
}
async function startEngine() {
  engine = spawn(process.execPath, [path.join(root, '.e2e-tmp/thumbnail-baseline/engine-timing.mjs')], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...cleanEnv(), AUTH_ENABLED: 'false', DATA_DIR: path.join(state, 'agent.db'), ENCRYPTION_KEY: fs.readFileSync(path.join(fixture, 'fixture-encryption-key'), 'utf8'), WORKSPACE_ROOT: path.join(fixture, 'engine/private-workspace'), AETHER_ALLOWED_WORKSPACE_ROOTS: fixture, AETHER_WORKSPACE_BINDINGS_FILE: path.join(fixture, 'engine/bindings.json'), AETHER_GLOBAL_DIR: path.join(fixture, 'engine/global'), AETHER_SQLITE_MODE: 'memory', SKILLS_ROOT: path.join(fixture, 'engine/skills'), MCP_CONFIG_PATH: path.join(fixture, 'engine/mcp.json'), PROGRAMDATA: path.join(fixture, 'managed-config'), AETHER_ENGINE_HOST: '127.0.0.1', AETHER_ENGINE_PORT: String(port), AETHER_INSTANCE_TOKEN: token, AETHER_DESKTOP_OWNED: '1', AETHER_RUNTIME_PROFILE: 'cli-lite', AETHER_BASELINE_EVENTS: path.join(fixture, 'engine.jsonl'), AETHER_BASELINE_GENERATION: 'scale', DEFAULT_SECURITY_MODE: 'standard', HISTORY_BACKEND: 'jsonl', OSM_MODE: 'balanced', ENABLE_LONG_TERM_MEMORY: 'false', QA_LOG_ENABLED: 'false', LOG_LEVEL: 'warn', NODE_ENV: 'development', LLM_PROVIDER: 'openai', LLM_PRIMARY_MODEL: modelId, LLM_MODEL: modelId, LLM_FALLBACK_MODEL: '' } })
  engineStartedAt = Date.now(); engineClosed = new Promise(done => { engine.once('error', error => done({ error: error.message })); engine.once('close', (code, signal) => done({ code, signal })) })
  let log = ''; for (const stream of [engine.stdout, engine.stderr]) stream.on('data', bytes => { log = (log + bytes).slice(-150000); fs.appendFileSync(path.join(fixture, 'engine-process.log'), bytes) })
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    if (engine.exitCode !== null) throw new Error('Engine exited: ' + log)
    try { const response = await fetch(origin + '/health', { headers: headers(), signal: AbortSignal.timeout(2000) }); if (response.ok) return } catch {}
    await new Promise(done => setTimeout(done, 250))
  }
  throw new Error('Engine startup timeout: ' + log)
}
async function stopEngine() {
  if (!engine) return
  markMediaLifecycle('engine-stopping')
  if (engine.connected) engine.send({ command: 'shutdown' })
  if (!await Promise.race([engineClosed.then(() => true), new Promise(done => setTimeout(() => done(false), 12000))])) {
    const { stopCommandProcessTree } = await import(pathToFileURL(path.join(engineDist, 'core/command-jobs/process-tree.js')))
    await stopCommandProcessTree(engine, engineStartedAt)
  }
  await engineClosed; engine = undefined
  markMediaLifecycle('engine-stopped')
  save()
}
async function publishImages() {
  if (!args.has('reuse-published')) {
    const baseUrl = await startProvider()
    const existing = await api('/models').catch(() => [])
    const models = Array.isArray(existing) ? existing : existing.models ?? existing.items ?? []
    let catalog = models.find(item => item.modelId === modelId || item.id === modelId)
    if (catalog) await api('/models/' + encodeURIComponent(catalog.id), 'PUT', { baseUrl, apiKey: 'fixture-not-a-real-credential', isEnabled: true })
    else catalog = await api('/models', 'POST', { modelId, modelKind: 'image', provider: 'custom', apiFormat: 'openai', baseUrl, apiKey: 'fixture-not-a-real-credential', isEnabled: true })
    await api('/models/' + encodeURIComponent(catalog.id), 'PUT', { isEnabled: true })
    // Four is the engine's actual per-message reference limit, not a test shortcut.
    for (let offset = 0; offset < manifest.images.length; offset += 4) {
      const batch = manifest.images.slice(offset, offset + 4), prompt = `SCALE_OUTPUT_${offset / 4} unique isolated image fixture`
      const before = await api('/chat/snapshot?sessionId=' + sessionId)
      const existingResult = before.history.find(row => row.metadata?.finalResult?.items.some(item => item.imageFrame?.prompt === prompt))?.metadata?.finalResult
      if (existingResult) {
        const names = existingResult.imageInputs?.map(item => item.name).join(',')
        if (names !== batch.map(item => item.name).join(',')) throw new Error(`Unexpected prompt/input mismatch at ${offset / 4}`)
        continue
      }
      await api('/chat', 'POST', { sessionId, model: catalog.id, imageGenerationModelRef: catalog.id, requiredModelKind: 'image', message: prompt, workspacePaths: [workspace], attachments: batch.map(item => ({ name: item.name, type: 'image/png', attachmentId: item.name })), imageBatch: { count: 1, mode: 'independent' }, memoryScope: 'off', mcpServers: [], thinkingMode: false })
      const deadline = Date.now() + 300000
      let result
      while (Date.now() < deadline && !result) {
        const current = await api('/chat/snapshot?sessionId=' + sessionId)
        result = current.history.find(row => row.metadata?.finalResult?.items.some(item => item.imageFrame?.prompt === prompt))?.metadata?.finalResult
        if (!result) await new Promise(done => setTimeout(done, 250))
      }
      if (!result) throw new Error(`Chat stream ended without a visible durable final result: ${offset / 4}; not retrying automatically`)
      console.log(JSON.stringify({ publishedRequests: Math.floor(offset / 4) + 1, total: Math.ceil(manifest.images.length / 4) }))
    }
  }
  const snapshot = await api('/chat/snapshot?sessionId=' + sessionId)
  const results = snapshot.history.flatMap(row => row.metadata?.finalResult ? [row.metadata.finalResult] : [])
  const outputItems = results.flatMap(result => result.items.filter(item => item.kind === 'image'))
  const expectedOutputs = Math.ceil(manifest.images.length / 4)
  report.publication = { results: results.length, outputImages: outputItems.length, inputImages: results.reduce((sum, result) => sum + (result.imageInputs?.length ?? 0), 0), runStatus: snapshot.run?.status }
  if (report.publication.inputImages !== manifest.images.length || outputItems.length !== expectedOutputs || results.length !== expectedOutputs) throw new Error(`Expected ${manifest.images.length} inputs and ${expectedOutputs} outputs, got ${report.publication.inputImages}/${outputItems.length}`)
  report.publication.uniqueInputHashes = new Set(results.flatMap(result => (result.imageInputs ?? []).map(item => item.sha256))).size
  report.publication.uniqueOutputHashes = new Set(outputItems.map(item => item.sha256)).size
  if (report.publication.uniqueInputHashes !== manifest.images.length || report.publication.uniqueOutputHashes !== expectedOutputs) throw new Error('Published input/output hashes are not unique')
  json(path.join(fixture, 'publication.json'), { results, report: report.publication })
  report.assetValidation = { expected: manifest.images.length + outputItems.length, validated: 0, failures: [] }
  // Each image is independently rendered and hashed. Thumbnail reads are the real
  // authorized engine asset route, not a loopback substitute for UI success.
  for (const result of results) for (const item of [...(result.imageInputs ?? []), ...result.items.filter(item => item.kind === 'image')]) {
    const match = /reference-(\d+)\.png/.exec(item.name)
    const input = Boolean(match)
    const index = input ? Number(match[1]) : outputItems.findIndex(output => output.assetId === item.assetId)
    const expected = hash(renderFixtureImage(index, !input))
    if (item.sha256.replace(/^sha256:/, '') !== expected) { report.assetValidation.failures.push({ assetId: item.assetId, expected, actual: item.sha256 }); continue }
    try {
      const response = await fetch(`${origin}/api/v1/conversation/result-asset/thumbnail?${new URLSearchParams({ sessionId, runId: result.runId, assetId: item.assetId })}`, { headers: headers(), signal: AbortSignal.timeout(30000) })
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error(`HTTP ${response.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (!bytes.length || Number(response.headers.get('x-image-width')) !== 640 || Number(response.headers.get('x-image-height')) !== 480) throw new Error('Incomplete real thumbnail')
      report.assetValidation.validated++
    } catch (error) { report.assetValidation.failures.push({ assetId: item.assetId, error: String(error) }) }
  }
  save()
  if (report.assetValidation.validated !== report.assetValidation.expected) throw new Error(`Real thumbnail validation ${report.assetValidation.validated}/${report.assetValidation.expected}`)
}
async function publishGeneratedMedia(baseUrl) {
  if (!requested.generatedMedia || (!manifest.videos.length && !manifest.audio.length)) return
  const existing = await api('/models')
  const models = Array.isArray(existing) ? existing : existing.models ?? existing.items ?? []
  const create = async payload => {
    console.log(JSON.stringify({ creatingMediaModel: payload.modelKind, modelId: payload.modelId }))
    const found = models.find(item => item.modelId === payload.modelId)
    const created = found
      ? await api('/models/' + encodeURIComponent(found.id), 'PUT', { ...payload, isEnabled: true })
      : await api('/models', 'POST', payload)
    await api('/models/' + encodeURIComponent(created.id), 'PUT', { isEnabled: true })
    return created.id
  }
  const chat = await create({ modelId: 'media-scale-chat', modelKind: 'chat', provider: 'custom', apiFormat: 'openai', baseUrl: baseUrl.replace(/\/v1$/, '/chat'), apiKey: 'fixture-not-a-real-credential', capabilityOverrides: { toolCalling: true, contextWindow: 1_000_000 } })
  const video = manifest.videos.length ? await create({ modelId: 'comfy/minimax-h3/text-to-video', modelKind: 'video', provider: 'custom', baseUrl: baseUrl.replace(/\/v1$/, '/fal'), apiKey: 'fixture-not-a-real-credential', mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '20s' } }) : null
  const audio = manifest.audio.length ? await create({ modelId: 'minimax/music-3', modelKind: 'audio', provider: 'openai', baseUrl: baseUrl.replace(/\/v1$/, '/fal'), apiKey: 'fixture-not-a-real-credential', mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '60s', outputFormat: 'wav' } }) : null
  const publications = []
  for (const kind of ['video', 'audio']) {
    const items = manifest[kind === 'video' ? 'videos' : 'audio']
    for (let index = 0; index < items.length; index++) {
      const item = items[index], prompt = `SCALE_${kind.toUpperCase()}_${index} unique isolated generated media`
      let snapshot = await api('/chat/snapshot?sessionId=' + sessionId)
      const find = data => data.history.flatMap(row => row.metadata?.finalResult ? [row.metadata.finalResult] : [])
        .find(result => result.items.some(output => output.mediaAssetId && output.sha256.replace(/^sha256:/, '') === item.sha256))
      let result = find(snapshot)
      if (!result) {
        await api('/chat', 'POST', { sessionId, model: chat, ...(kind === 'video' ? { videoGenerationModelRef: video } : { audioMusicModelRef: audio }), message: prompt, workspacePaths: [workspace], memoryScope: 'off', mcpServers: [], thinkingMode: false })
        const deadline = Date.now() + 90000
        let lastStatus = -Infinity
        while (Date.now() < deadline && !result) {
          snapshot = await api('/chat/snapshot?sessionId=' + sessionId)
          result = find(snapshot)
          if (!result && Date.now() - lastStatus > 3000) {
            const jobs = await api('/media/jobs?sessionId=' + sessionId)
            console.log(JSON.stringify({ mediaPublicationPending: kind, index, run: snapshot.run?.status, jobs: jobs.slice(0, 3).map(job => ({ jobId: job.jobId, status: job.status, error: job.errorMessage, upstream: job.upstream })) }))
            lastStatus = Date.now()
          }
          if (!result) await new Promise(done => setTimeout(done, 500))
        }
      }
      if (!result) throw new Error(`No durable real ${kind} result for ${item.name}`)
      const published = result.items.find(output => output.mediaAssetId && output.sha256.replace(/^sha256:/, '') === item.sha256)
      publications.push({ kind, name: item.name, sha256: item.sha256, bytes: item.bytes, assetId: published.mediaAssetId, runId: result.runId })
      console.log(JSON.stringify({ publishedGeneratedMedia: publications.length, total: manifest.videos.length + manifest.audio.length }))
    }
  }
  report.generatedMedia = publications
  json(path.join(fixture, 'generated-media-publication.json'), publications)
}
async function captureLaunchState(signal) {
  if (!app || !page || page.isClosed()) return
  const timeout = label => new Promise(resolve => setTimeout(() => resolve({ error: `${label} timed out after 5000ms` }), 5000))
  try {
    const native = await Promise.race([app.evaluate(({ BrowserWindow, app: electronApp }) => BrowserWindow.getAllWindows().map(window => ({
      id: window.id, visible: window.isVisible(), destroyed: window.isDestroyed(), bounds: window.getBounds(),
      loading: window.webContents.isLoading(), url: window.webContents.getURL(), title: window.getTitle(),
      gpuCompositing: electronApp.getGPUFeatureStatus().gpu_compositing
    }))), timeout('main-process inspection')])
    const renderer = await Promise.race([page.evaluate(() => ({
      readyState: document.readyState, url: location.href, title: document.title,
      rootChildren: document.querySelector('#root')?.childElementCount,
      bodyTextLength: document.body.innerText.length,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      engineStatus: document.querySelector('.status-bar__engine')?.textContent
    })), timeout('renderer inspection')])
    const entry = { at: new Date().toISOString(), signal, native, renderer }
    report.launchDiagnostics ??= []
    report.launchDiagnostics.push(entry)
    fs.appendFileSync(path.join(fixture, 'logs/launch-diagnostics.jsonl'), JSON.stringify(entry) + '\n')
    console.log(JSON.stringify({ launchState: entry }))
  } catch (error) {
    report.launchDiagnostics ??= []
    report.launchDiagnostics.push({ at: new Date().toISOString(), signal, error: String(error) })
  }
}
async function waitForEngineReady() {
  const started = Date.now()
  let lastDiagnostic = 0
  while (Date.now() - started < 90000) {
    if (await page.locator('.status-bar').filter({ hasText: '引擎：就绪' }).waitFor({ state: 'visible', timeout: 250 }).then(() => true).catch(() => false)) return
    if (Date.now() - lastDiagnostic >= 5000) {
      lastDiagnostic = Date.now()
      await captureLaunchState('waiting-engine-ready')
    }
    await new Promise(done => setTimeout(done, 250))
  }
  await captureLaunchState('engine-ready-timeout')
  throw new Error('Window did not reach engine-ready state within 90000ms; see launch-diagnostics.jsonl')
}
async function waitForSessionContentInteractive(mark = () => {}) {
  await page.locator('.work-conversation').waitFor({ state: 'visible', timeout: 60000 })
  await page.locator('.conversation-turn-window [data-window-turn]').first().waitFor({ state: 'visible', timeout: 60000 })
  mark('session-content-visible')
  const input = page.locator('.work-conversation').getByRole('textbox', { name: '继续对话', exact: true })
  await input.waitFor({ state: 'visible', timeout: 60000 })
  mark('session-input-visible')
  if (await input.getAttribute('contenteditable') !== 'true') throw new Error('Session content is visible but the message editor is not editable')
  // Exercise editing without submitting. This isolated fixture has no user draft.
  await input.fill('aether-launch-interaction-probe')
  if (await input.textContent() !== 'aether-launch-interaction-probe') throw new Error('The visible message editor did not accept real input')
  await input.fill('')
}
async function closeApp() {
  if (!app) return
  markMediaLifecycle('window-closing')
  await app.close()
  app = undefined
  page = undefined
}
function instrumentFrozenBridge() {
  const rendererDirectory = path.join(appRoot, 'out/renderer/assets')
  const rendererName = fs.readdirSync(rendererDirectory).find(name => /^index-.*\.js$/.test(name) && fs.readFileSync(path.join(rendererDirectory, name), 'utf8').includes('await this.persistence.write(this.key, payload);'))
  if (!rendererName) throw new Error('Frozen renderer persistence entry not found')
  const rendererFile = path.join(rendererDirectory, rendererName)
  const rendererSource = fs.readFileSync(rendererFile, 'utf8')
  let finalRendererSource = rendererSource
  const persistEntry = 'persist(immediate = false) {'
  const rendererMark = (operation, at = 'performance.now()') => `console.log('[media-scale-renderer] ' + JSON.stringify({ operation: '${operation}', wallTime: Date.now(), at: ${at} }));`
  if (args.has('launch-content-markers')) {
    const marks = [
      ['renderer-module-evaluated', `bootstrapRenderer();`, `${rendererMark('renderer-module-evaluated')}\nbootstrapRenderer();\n${rendererMark('renderer-bootstrap-returned')}`],
      ['react-root-render', `clientExports.createRoot(document.getElementById("root")).render(`, `${rendererMark('react-root-render')}\nclientExports.createRoot(document.getElementById("root")).render(`],
      ['application-view-render', `function ApplicationView() {
  const controller = useSessionController();`, `function ApplicationView() {
  ${rendererMark('application-view-render')}
  const controller = useSessionController();`],
      ['session-restore-start', `if (!force && hydrateCachedView(activeId, { activity: currentTask?.activity, archived: currentTask?.archived })) {`,
        `${rendererMark('session-restore-start')}\n    if (!force && hydrateCachedView(activeId, { activity: currentTask?.activity, archived: currentTask?.archived })) {`],
      ['snapshot-request-complete', `if (!current2()) return { kind: "stale" };
        if (!result2.ok || !result2.data || result2.data.schemaVersion !== 1 || result2.data.sessionId !== sessionId || result2.data.eventId !== null && !parseEngineStreamCursor(result2.data.eventId)) {`,
        `if (!current2()) return { kind: "stale" };
        ${rendererMark('snapshot-request-complete')}
        if (!result2.ok || !result2.data || result2.data.schemaVersion !== 1 || result2.data.sessionId !== sessionId || result2.data.eventId !== null && !parseEngineStreamCursor(result2.data.eventId)) {`],
      ['snapshot-restored', `const restored = restoreChatSnapshot(snapshot2);`, `${rendererMark('snapshot-transform-start')}\n        const restored = restoreChatSnapshot(snapshot2);\n        ${rendererMark('snapshot-transform-complete')}`],
      ['snapshot-messages-committed', `commitUsageAnchor(createSessionUsageAnchor(restoredMessages, snapshot2.sessionUsage, snapshot2.sessionSubagentUsage, snapshot2.subagentRuns, snapshot2.publishedUsage));
        commitMessages(restoredMessages);`, `commitUsageAnchor(createSessionUsageAnchor(restoredMessages, snapshot2.sessionUsage, snapshot2.sessionSubagentUsage, snapshot2.subagentRuns, snapshot2.publishedUsage));
        ${rendererMark('snapshot-messages-before-commit')}
        commitMessages(restoredMessages);
        ${rendererMark('snapshot-messages-committed')}`],
      ['session-loaded', `if (!alive || epoch !== getEngineSource()) return;
      setLoaded({ source, epoch, id: activeId });`,
        `if (!alive || epoch !== getEngineSource()) return;
      ${rendererMark('session-loaded')}
      setLoaded({ source, epoch, id: activeId });`],
      ['display-history-published', `onPage: (cache22) => {
            if (!valid2()) return;`, `onPage: (cache22) => {
            if (!valid2()) return;
            ${rendererMark('display-history-published')}`],
      ...(args.has('launch-turn-measures') ? [['conversation-turn-measure', `const update2 = () => {
      const child2 = element.firstElementChild;
      const margin = child2 ? Number.parseFloat(getComputedStyle(child2).marginBottom) || 0 : 0;
      onMeasure(id, element.getBoundingClientRect().height + margin);
    };`, `const update2 = () => {
      const measureStarted = performance.now();
      const child2 = element.firstElementChild;
      const margin = child2 ? Number.parseFloat(getComputedStyle(child2).marginBottom) || 0 : 0;
      const styleReadAt = performance.now();
      const measuredHeight = element.getBoundingClientRect().height + margin;
      const layoutReadAt = performance.now();
      onMeasure(id, measuredHeight);
      console.log('[media-scale-renderer] ' + JSON.stringify({ operation: 'conversation-turn-measure', wallTime: Date.now(), at: measureStarted, turnId: id, styleMs: styleReadAt - measureStarted, layoutMs: layoutReadAt - styleReadAt, updateMs: performance.now() - layoutReadAt, measuredHeight }));
    };`]] : []),
      ['conversation-renderable', `const conversationCatalog = reactExports.useMemo(() => sessionConversationCatalog(conversationGroups, displayTurns), [conversationGroups, displayTurns]);`,        `const conversationCatalog = reactExports.useMemo(() => sessionConversationCatalog(conversationGroups, displayTurns), [conversationGroups, displayTurns]);
    if (controller.messages.length && !globalThis.__mediaScaleConversationRenderable) {
      globalThis.__mediaScaleConversationRenderable = true;
      ${rendererMark('conversation-renderable')}
    }`],
      ['conversation-body-committed', `if (!followBottom()) measureScrollPosition();
  }, [controller.messages, controller.todos, controller.loading, controller.streaming, controller.launching, bottomRequest, active2, followBottom, measureScrollPosition]);`,
        `if (!followBottom()) measureScrollPosition();
    if (controller.messages.length && !globalThis.__mediaScaleConversationCommitted) {
      globalThis.__mediaScaleConversationCommitted = true;
      ${rendererMark('conversation-body-committed')}
    }
  }, [controller.messages, controller.todos, controller.loading, controller.streaming, controller.launching, bottomRequest, active2, followBottom, measureScrollPosition]);`],
    ]
    for (const [name, original, replacement] of marks) {
      if (finalRendererSource.split(original).length !== 2) throw new Error(`Frozen launch marker is not unique: ${name}`)
      finalRendererSource = finalRendererSource.replace(original, replacement)
    }
    report.notes.push('--launch-content-markers adds timestamp-only marks to the frozen renderer. These are diagnostic samples, not clean baselines or product changes.')
  }
  if (args.has('defer-launch-turn-measure')) {
    const original = `    const observer2 = new ResizeObserver(update2);
    observer2.observe(element);
    update2();
    return () => observer2.disconnect();`
    const replacement = `    const observer2 = new ResizeObserver(update2);
    observer2.observe(element);
    const measureFrame = requestAnimationFrame(update2);
    return () => {
      observer2.disconnect();
      cancelAnimationFrame(measureFrame);
    };`
    if (finalRendererSource.split(original).length !== 2) throw new Error('Frozen initial turn measurement shape changed; deferred A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, replacement)
    report.notes.push('--defer-launch-turn-measure moves only MeasuredTurn initial synchronous reads to one requestAnimationFrame in this frozen copy. ResizeObserver updates, real content, media and windowing remain enabled. This is a diagnostic A/B, not a product change or clean baseline.')
  }
  if (args.has('bridge-timing')) {
  const file = path.join(appRoot, 'out/preload/index.js')
  const source = fs.readFileSync(file, 'utf8')
  const original = 'write: (key, payload) => electron.ipcRenderer.invoke(IPC.invoke.canvasBoardWrite, key, JSON.stringify(payload)),'
  if (!source.includes(original)) throw new Error('Frozen preload canvasBoard.write shape changed; bridge instrumentation was not applied')
  const replacement = `write: (key, payload) => {
      const at = performance.now()
      const serialized = JSON.stringify(payload)
      const stringifyMs = performance.now() - at
      const invokeAt = performance.now()
      const pending = electron.ipcRenderer.invoke(IPC.invoke.canvasBoardWrite, key, serialized)
      console.log('[media-scale-bridge] ' + JSON.stringify({ operation: 'write-invoke', wallTime: Date.now(), at, stringifyMs, synchronousInvokeMs: performance.now() - invokeAt, serializedBytes: serialized.length }))
      void pending.then(() => console.log('[media-scale-bridge] ' + JSON.stringify({ operation: 'write-settled', wallTime: Date.now(), at, settledMs: performance.now() - at })))
      return pending
    },`
  fs.writeFileSync(file, source.replace(original, replacement))
  const bridgeAwait = 'await this.persistence.write(this.key, payload);'
  if (!rendererSource.includes(persistEntry)) throw new Error('Frozen renderer persistence shape changed; renderer timing was not applied')
  const rendererMark = (operation, at = 'performance.now()') => `console.log('[media-scale-renderer] ' + JSON.stringify({ operation: '${operation}', wallTime: Date.now(), at: ${at} }));`
  finalRendererSource = rendererSource
    .replace(persistEntry, persistEntry + '\n' + rendererMark('persist-enter'))
    .replace(bridgeAwait, `const bridgeAt = performance.now();\n          ${rendererMark('bridge-call-enter', 'bridgeAt')}\n          try {\n            await this.persistence.write(this.key, payload);\n          } finally {\n            ${rendererMark('bridge-call-settled', 'bridgeAt')}\n          }`)
  }
  if (args.has('image-thumbnail-timing')) {
    const marks = [
      ['async function loadThumbnail(result2, item, source, key2, signal, fetchMissing, priority = "near") {\n',
        'async function loadThumbnail(result2, item, source, key2, signal, fetchMissing, priority = "near") {\n  const thumbnailAt = performance.now();\n  console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'request\', wallTime: Date.now(), at: thumbnailAt, requestKey: key2, priority }));\n'],
      ['    const queued = thumbnailQueue.run(taskController.signal, priority, async () => {\n',
        '    const queued = thumbnailQueue.run(taskController.signal, priority, async () => {\n      console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'queue-start\', wallTime: Date.now(), at: performance.now(), requestKey: key2, requestId, queuedMs: performance.now() - thumbnailAt, priority, taskAborted: taskController.signal.aborted }));\n'],
      ['    const cancel = () => {\n      if (taskController.signal.aborted) return;\n      taskController.abort();',
        '    const cancel = () => {\n      if (taskController.signal.aborted) return;\n      console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'cancel-requested\', wallTime: Date.now(), at: performance.now(), requestKey: key2, requestId }));\n      taskController.abort();'],
      ['      const loaded = await readResultImageThumbnail({',
        '      const readAt = performance.now();\n      console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'read-start\', wallTime: Date.now(), at: readAt, requestKey: key2, requestId }));\n      const loaded = await readResultImageThumbnail({'],
      ['      assertFresh();\n      const shared2 = cachedThumbnail(contentKey);',
        '      console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'read-settled\', wallTime: Date.now(), at: performance.now(), requestKey: key2, requestId, readMs: performance.now() - readAt, taskAborted: taskController.signal.aborted, bytes: loaded.bytes.byteLength }));\n      assertFresh();\n      const shared2 = cachedThumbnail(contentKey);'],
      ['    void loadThumbnail(result2, item, source, key2, controller.signal, fetchMissing, priority).then((entry) => {',
        '    const consumerAt = performance.now();\n    void loadThumbnail(result2, item, source, key2, controller.signal, fetchMissing, priority).then((entry) => {\n      console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'consumer-resolved\', wallTime: Date.now(), at: performance.now(), requestKey: key2, elapsedMs: performance.now() - consumerAt, cached: Boolean(entry) }));'],
      ['      setLoaded({ key: key2, attempt, url: entry.url, width: entry.width, height: entry.height });',
        '      console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'url-ready\', wallTime: Date.now(), at: performance.now(), requestKey: key2, url: entry.url }));\n      setLoaded({ key: key2, attempt, url: entry.url, width: entry.width, height: entry.height });'],
      ['      "data-canvas-image-quality": "thumbnail",\n      draggable: false,',
        '      "data-canvas-image-quality": "thumbnail",\n      ref: element => { if (element) console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'img-mounted\', wallTime: Date.now(), at: performance.now(), url: element.getAttribute(\'src\'), complete: element.complete })); },\n      onLoad: event => console.log(\'[media-scale-thumbnail] \' + JSON.stringify({ operation: \'img-load\', wallTime: Date.now(), at: performance.now(), url: event.currentTarget.getAttribute(\'src\'), complete: event.currentTarget.complete })),\n      draggable: false,']
    ]
    for (const [original, replacement] of marks) {
      if (finalRendererSource.split(original).length !== 2) throw new Error(`Frozen image thumbnail shape changed: ${original.slice(0, 100)}`)
      finalRendererSource = finalRendererSource.replace(original, replacement)
    }
    report.notes.push('--image-thumbnail-timing records thumbnail request, queue start, IPC read, URL readiness and browser image decode timestamps in this frozen renderer. Queue scheduling, priorities, cancellation and loading behavior are unchanged. This diagnostic sample is not a clean performance baseline.')
  }
  if (args.has('skip-drag-save')) {
    const moveManyEntry = '  moveMany(updates) {'
    if (!finalRendererSource.includes(moveManyEntry)) throw new Error('Frozen moveMany shape changed; save suppression was not applied')
    finalRendererSource = finalRendererSource
      .replace(moveManyEntry, moveManyEntry + '\n    globalThis.__mediaScaleSkipDragSave = true;')
      .replace(persistEntry, persistEntry + '\n    if (globalThis.__mediaScaleSkipDragSave) return false;')
    report.notes.push('--skip-drag-save suppresses all CanvasBoard.persist calls after the measured moveMany in this frozen copy. Startup recovery remains enabled; later pan/zoom writes are also excluded from this diagnostic control. This is not a product change or a persistence acceptance result.')
  }
  if (args.has('drag-settlement')) {
    const pointerEnd = `    if (g.moved) suppressDoubleClick.current = performance.now() + 350;
    settle2(!cancel || document.visibilityState === "hidden");
    setDragging(false);
    setDraggedIds(/* @__PURE__ */ new Set());`
    const instrumentedPointerEnd = `    if (g.moved) suppressDoubleClick.current = performance.now() + 350;
    const dragSettleAt = performance.now();
    ${rendererMark('pointer-up-enter', 'dragSettleAt')}
    settle2(!cancel || document.visibilityState === "hidden");
    ${rendererMark('settle-returned', 'dragSettleAt')}
    setDragging(false);
    setDraggedIds(/* @__PURE__ */ new Set());
    ${rendererMark('pointer-up-returned', 'dragSettleAt')}`
    if (!finalRendererSource.includes(pointerEnd)) throw new Error('Frozen pointer settlement shape changed; drag timing was not applied')
    finalRendererSource = finalRendererSource.replace(pointerEnd, instrumentedPointerEnd)
      .replace('  moveMany(updates) {\n', '  moveMany(updates) {\n    ' + rendererMark('move-many-enter'))
      .replace('    if (updateView) draw.current(null);\n', '    ' + rendererMark('draw-enter') + '\n    if (updateView) draw.current(null);\n    ' + rendererMark('draw-returned') + '\n')
  }
  if (args.has('drag-settlement-detail')) {
    if (!args.has('drag-settlement')) throw new Error('--drag-settlement-detail requires --drag-settlement and --bridge-timing')
    const detailMark = (operation, at = 'performance.now()', details = '') => `if (globalThis.__mediaScaleDragSettlement) console.log('[media-scale-renderer] ' + JSON.stringify({ operation: '${operation}', wallTime: Date.now(), at: ${at}, ${details} }));`
    const inject = (before, after) => {
      if (!finalRendererSource.includes(before)) throw new Error(`Frozen settlement detail shape changed: ${before.slice(0, 100)}`)
      finalRendererSource = finalRendererSource.replace(before, after)
    }
    inject("    const dragSettleAt = performance.now();", "    const dragSettleAt = performance.now();\n    globalThis.__mediaScaleDragSettlement = true;")
    inject("    console.log('[media-scale-renderer] ' + JSON.stringify({ operation: 'pointer-up-returned', wallTime: Date.now(), at: dragSettleAt }));",
      "    console.log('[media-scale-renderer] ' + JSON.stringify({ operation: 'pointer-up-returned', wallTime: Date.now(), at: dragSettleAt }));\n    queueMicrotask(() => { " + detailMark('pointer-up-microtask', 'dragSettleAt', 'elapsedMs: performance.now() - dragSettleAt') + ' });')
    inject('  const links = reactExports.useMemo(() => {\n    const moved = canvasLinksAfterMove(previousNodes.current, state2.nodes, previousLinks.current);\n    previousNodes.current = state2.nodes;\n    previousLinks.current = moved ?? canvasImageLinks(state2.nodes);\n    return previousLinks.current;\n  }, [state2.nodes]);',
      detailMark('render-enter', 'performance.now()') + '\n  const links = reactExports.useMemo(() => {\n    ' + detailMark('links-enter') + '\n    const moved = canvasLinksAfterMove(previousNodes.current, state2.nodes, previousLinks.current);\n    previousNodes.current = state2.nodes;\n    previousLinks.current = moved ?? canvasImageLinks(state2.nodes);\n    ' + detailMark('links-returned', 'performance.now()', 'count: previousLinks.current.length, reused: moved !== null') + '\n    return previousLinks.current;\n  }, [state2.nodes]);')
    inject('  const visibleLinks = reactExports.useMemo(() => {',
      '  const visibleLinks = reactExports.useMemo(() => {\n    ' + detailMark('visible-links-enter'))
    inject('    return clipped2;\n  }, [links, state2.camera, size2, cardViews, selectedSet, multiSelected]);',
      '    ' + detailMark('visible-links-returned', 'performance.now()', 'count: clipped2.length, inputCount: links.length') + '\n    return clipped2;\n  }, [links, state2.camera, size2, cardViews, selectedSet]);')
    inject('    if (links.length <= 24 || size2.width <= 0 || size2.height <= 0) return links;',
      '    if (links.length <= 24 || size2.width <= 0 || size2.height <= 0) { ' + detailMark('visible-links-returned', 'performance.now()', 'count: links.length, inputCount: links.length') + ' return links; }')
    inject('  const renderedNodes = windowCanvasNodes(state2.nodes, cardViews, (node) => ({',
      detailMark('draw-layout-returned', 'performance.now()', 'visibleLinkCount: visibleLinks.length') + '\n  const renderedNodes = windowCanvasNodes(state2.nodes, cardViews, (node) => ({')
    inject('  return /* @__PURE__ */ jsxRuntimeExports.jsxs("section", { ref: canvasRoot, className: "session-canvas"',
      detailMark('render-returned', 'performance.now()', 'renderedNodeCount: renderedNodes.length, visibleLinkCount: visibleLinks.length') + '\n  return /* @__PURE__ */ jsxRuntimeExports.jsxs("section", { ref: canvasRoot, className: "session-canvas"')
    report.notes.push('--drag-settlement-detail instruments render, link calculations, layout effect and post-event microtask in the frozen renderer. Counts describe rendered candidates, not an assumption about committed DOM. This instrumented run is not a clean performance baseline.')
  }
  if (args.has('defer-nav-row-reveal')) {
    const original = `  reactExports.useLayoutEffect(() => {
    if (expanded2) revealNavRow(listRef.current, listRef.current?.querySelector('[aria-current="true"]'));
  }, [expanded2, activeId]);`
    const replacement = `  reactExports.useLayoutEffect(() => {
    if (!expanded2) return;
    const revealFrame = requestAnimationFrame(() => revealNavRow(listRef.current, listRef.current?.querySelector('[aria-current="true"]')));
    return () => cancelAnimationFrame(revealFrame);
  }, [expanded2, activeId]);`
    if (!finalRendererSource.includes(original)) throw new Error('Frozen navigation reveal shape changed; deferred-reveal A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, replacement)
    report.notes.push('--defer-nav-row-reveal moves only the existing collapsed navigation row reveal to the next animation frame in this frozen copy. The earlier opening-frame reveal remains, so the selected row still scrolls normally. Conversation mounting, measurement, media and persistence remain enabled. This diagnostic A/B is not a clean baseline or product change.')
  }
  if (args.has('skip-inactive-inline-resolver')) {
    const resolverMemo = `  const resolveInlineFile = reactExports.useMemo(() => {
    const resolver = buildSessionInlineFileResolver(controller.messages, task.id, task.workspacePath, previousFileResolver.current);
    previousFileResolver.current = resolver;
    return resolver;
  }, [controller.messages, task.id, task.workspacePath]);`
    const inactiveResolverMemo = `  const resolveInlineFile = reactExports.useMemo(() => {
    if (!active && previousFileResolver.current) return previousFileResolver.current;
    const resolver = buildSessionInlineFileResolver(controller.messages, task.id, task.workspacePath, previousFileResolver.current);
    previousFileResolver.current = resolver;
    return resolver;
  }, [active, controller.messages, task.id, task.workspacePath]);`
    if (!finalRendererSource.includes(resolverMemo)) throw new Error('Frozen conversation resolver memo changed; inactive-resolver A/B was not applied')
    finalRendererSource = finalRendererSource.replace(resolverMemo, inactiveResolverMemo)
    report.notes.push('--skip-inactive-inline-resolver retains the previous resolver while the conversation is inactive in this frozen renderer. Returning to the conversation recomputes from the latest messages; the canvas publication restore and all content remain unchanged. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('drag-stable-visible-links')) {
    const linksDeclaration = '  const visibleLinks = reactExports.useMemo(() => {'
    const linksReturn = '    return clipped2;\n  }, [links, state2.camera, size2, cardViews, selectedSet, multiSelected]);'
    const stableReturn = `    const previous = previousVisibleLinks.current;
    const next = previous.length === clipped2.length && previous.every((edge, index) => edge === clipped2[index]) ? previous : clipped2;
    previousVisibleLinks.current = next;
    return next;
  }, [links, state2.camera, size2, cardViews, selectedSet, multiSelected]);`
    if (!finalRendererSource.includes(linksDeclaration) || !finalRendererSource.includes(linksReturn)) throw new Error('Frozen visible-link memo shape changed; stable-list A/B was not applied')
    finalRendererSource = finalRendererSource.replace(linksDeclaration, '  const previousVisibleLinks = reactExports.useRef([]);\n' + linksDeclaration).replace(linksReturn, stableReturn)
    report.notes.push('--drag-stable-visible-links reuses the previous link array when every entry retains identity in this frozen renderer. Every visible link, all node moves, live SVG geometry, selection and persistence remain unchanged. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('drag-transform-preview')) {
    const positionWrites = `            const at2 = previewPoint(node, live);
            element.style.left = \`${'${at2.x}'}px\`;
            element.style.top = \`${'${at2.y}'}px\`;`
    const transformWrites = `            const at2 = previewPoint(node, live);
            element.style.left = \`${'${node.x}'}px\`;
            element.style.top = \`${'${node.y}'}px\`;
            element.style.transform = at2.x === node.x && at2.y === node.y ? "" : \`translate(${'${at2.x - node.x}'}px, ${'${at2.y - node.y}'}px)\`;`
    if (!finalRendererSource.includes(positionWrites)) throw new Error('Frozen node position writes changed; transform A/B was not applied')
    finalRendererSource = finalRendererSource.replace(positionWrites, transformWrites)
    report.notes.push('--drag-transform-preview changes only node position writes in this frozen renderer copy. It retains every selected node, updates edge paths normally, commits through moveMany, and preserves normal persistence. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('cache-inline-resolver-evidence')) {
    const declaration = 'const resolverStates = /* @__PURE__ */ new WeakMap();'
    if (finalRendererSource.split(declaration).length !== 2) throw new Error('Frozen inline resolver state changed; evidence-cache A/B was not applied')
    finalRendererSource = finalRendererSource.replace(declaration, `${declaration}
const mergedInlineToolChanges = /* @__PURE__ */ new WeakMap();
const inlinePathKeys = /* @__PURE__ */ new Map();
function inlinePathKey(path, root) {
  const key = JSON.stringify([root ?? "", path]);
  const cached = inlinePathKeys.get(key);
  if (cached !== void 0) return cached;
  const result = sessionChangePathKey(path, root);
  if (inlinePathKeys.size >= 12000) inlinePathKeys.delete(inlinePathKeys.keys().next().value);
  inlinePathKeys.set(key, result);
  return result;
}
function inlineToolChanges(tool) {
  const cached = mergedInlineToolChanges.get(tool);
  if (cached && cached.changes === tool.changes && cached.change === tool.change) return cached.merged;
  const merged = mergeFileChanges(tool.changes, tool.change);
  mergedInlineToolChanges.set(tool, { changes: tool.changes, change: tool.change, merged });
  return merged;
}`)
    const original = `function buildSessionInlineFileResolver(messages, sessionId, workspaceRoot, previous) {
  const scope2 = JSON.stringify([sessionId, workspaceRoot ? sessionChangePathKey(workspaceRoot) : ""]);`
    if (finalRendererSource.split(original).length !== 2) throw new Error('Frozen inline resolver entry changed; evidence-cache A/B was not applied')
    const resolverStart = finalRendererSource.indexOf(original)
    const resolverEnd = finalRendererSource.indexOf('\nfunction ', resolverStart + original.length)
    if (resolverEnd < 0) throw new Error('Frozen inline resolver end not found; evidence-cache A/B was not applied')
    let resolver = finalRendererSource.slice(resolverStart, resolverEnd)
    resolver = resolver.replace('sessionChangePathKey(workspaceRoot)', 'inlinePathKey(workspaceRoot, null)')
    resolver = resolver.replace('mergeFileChanges(tool.changes, tool.change)', 'inlineToolChanges(tool)')
    resolver = resolver.replace(/sessionChangePathKey\((path|change\.path|text|workspaceRoot), workspaceRoot\)/g, (_, expression) => `inlinePathKey(${expression}, workspaceRoot)`)
    finalRendererSource = finalRendererSource.slice(0, resolverStart) + resolver + finalRendererSource.slice(resolverEnd)
    report.notes.push('--cache-inline-resolver-evidence reuses per-tool merged change receipts and canonical path keys in this frozen renderer. Path ownership, deletion/revert ordering, final-result eligibility and resolution rules are unchanged; caches are bounded or weak. This is a diagnostic A/B, not a clean baseline or product change.')
  }
  if (args.has('count-publication-sync') || args.has('coalesce-background-publications')) {
    const call = 'board.syncPublications(publicationHistory);'
    const instrumented = `globalThis.__mediaScalePublicationSyncs = (globalThis.__mediaScalePublicationSyncs ?? 0) + 1;
        ${call}`
    if (!finalRendererSource.includes(call)) throw new Error('Frozen publication sync call changed; sync counting was not applied')
    finalRendererSource = finalRendererSource.replace(call, instrumented)
  }
  if (args.has('coalesce-background-publications')) {
    const original = `    if (publicationChanged) {
      lastPublicationBoardRef.current = { board, key: syncDigest.publicationKey };
      if (publicationHistory.observe(messages)) {
        globalThis.__mediaScalePublicationSyncs = (globalThis.__mediaScalePublicationSyncs ?? 0) + 1;
        board.syncPublications(publicationHistory);
        if (syncDigest.hasMediaTools) {
          board.syncMediaTools(resolvedMediaTools ?? canvasMediaTools(messages, sessionId));
        }
      }
    }`
    const replacement = `    const restoration = coalescingPublications.current;
    if (!missingPublications && restoration) {
      clearTimeout(restoration.publicationTimer);
      restoration.publicationTimer = null;
      coalescingPublications.current = null;
      globalThis.__mediaScalePublicationRestorationCompletions = (globalThis.__mediaScalePublicationRestorationCompletions ?? 0) + 1;
    }
    if (publicationChanged || (!missingPublications && restoration)) {
      if (publicationHistory.observe(messages)) {
        const activeRestoration = coalescingPublications.current;
        if (activeRestoration) {
          globalThis.__mediaScaleDeferredPublications = (globalThis.__mediaScaleDeferredPublications ?? 0) + 1;
          clearTimeout(activeRestoration.publicationTimer);
          activeRestoration.publicationTimer = setTimeout(() => {
            activeRestoration.publicationTimer = null;
            if (coalescingPublications.current !== activeRestoration || !current2()) return;
            globalThis.__mediaScaleDeferredPublicationFlushes = (globalThis.__mediaScaleDeferredPublicationFlushes ?? 0) + 1;
            globalThis.__mediaScalePublicationSyncs = (globalThis.__mediaScalePublicationSyncs ?? 0) + 1;
            board.syncPublications(publicationHistory);
            if (syncDigest.hasMediaTools) board.syncMediaTools(canvasMediaTools(messagesRef.current, sessionId));
          }, 40);
        } else {
          lastPublicationBoardRef.current = { board, key: syncDigest.publicationKey };
          globalThis.__mediaScalePublicationSyncs = (globalThis.__mediaScalePublicationSyncs ?? 0) + 1;
          board.syncPublications(publicationHistory);
          if (syncDigest.hasMediaTools) {
            board.syncMediaTools(resolvedMediaTools ?? canvasMediaTools(messages, sessionId));
          }
        }
      }
    }`
    if (finalRendererSource.split(original).length !== 2) throw new Error('Frozen publication sync shape changed; coalescing A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, replacement)
    const restorationRef = '  const restoringPublications = reactExports.useRef(null);'
    if (finalRendererSource.split(restorationRef).length !== 2) throw new Error('Frozen publication restoration ref changed; coalescing A/B was not applied')
    finalRendererSource = finalRendererSource.replace(restorationRef, restorationRef + '\n  const coalescingPublications = reactExports.useRef(null);')
    const activation = '    restoringPublications.current = restoration;'
    if (finalRendererSource.split(activation).length !== 2) throw new Error('Frozen publication restoration activation changed; coalescing A/B was not applied')
    finalRendererSource = finalRendererSource.replace(activation, activation + '\n    coalescingPublications.current = restoration;')
    finalRendererSource = finalRendererSource.replace('    syncDigest.legacyPromptKey\n  ]);', '    syncDigest.legacyPromptKey,\n    missingPublications\n  ]);')
    const flush = `      const restoration = coalescingPublications.current;
      if (restoration?.publicationTimer) {
        clearTimeout(restoration.publicationTimer);
        restoration.publicationTimer = null;
        publicationHistory?.observe(messagesRef.current);
        if (publicationHistory) {
          globalThis.__mediaScalePublicationExplicitFlushes = (globalThis.__mediaScalePublicationExplicitFlushes ?? 0) + 1;
          globalThis.__mediaScalePublicationSyncs = (globalThis.__mediaScalePublicationSyncs ?? 0) + 1;
          board.syncPublications(publicationHistory);
        }
      }
`
    for (const call of ['board.addImage(result2, item, size2, publicationHistory?.values());', 'board.revealMedia(result2, item);']) {
      if (finalRendererSource.split(call).length !== 2) throw new Error(`Frozen explicit publication action changed: ${call}`)
      finalRendererSource = finalRendererSource.replace(call, flush + '        ' + call)
    }
    const cleanup = `      if (restoringPublications.current === restoration) restoringPublications.current = null;`
    if (finalRendererSource.split(cleanup).length !== 2) throw new Error('Frozen publication restoration cleanup changed; coalescing A/B was not applied')
    finalRendererSource = finalRendererSource.replace(cleanup, `      clearTimeout(restoration.publicationTimer);
      if (coalescingPublications.current === restoration) coalescingPublications.current = null;
${cleanup}`)
    report.notes.push('--coalesce-background-publications observes every restored page immediately but coalesces only background syncPublications work for at most 40ms across the entire paged restoration, including interleaved foreground reads. Missing-history completion performs a final full sync; explicit pin/reveal flushes first. Live foreground publication, complete media recovery, selection, camera and persistence remain enabled. Counters are diagnostic samples, not a clean baseline or product change.')
  }
  if (args.has('canvas-overview-content-visibility')) {
    const original = 'this.world.style.visibility = "hidden";'
    if (!finalRendererSource.includes(original)) throw new Error('Frozen overview visibility shape changed; content-visibility A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, 'this.world.style.contentVisibility = "hidden";')
    report.notes.push('--canvas-overview-content-visibility substitutes content-visibility:hidden for visibility:hidden only while the real production overview is active in this frozen copy. It retains all cards, selection, moveMany, camera synchronization, persistence and normal restoration. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('defer-overview-restore')) {
    const original = '      if (!showOverview) overview.current?.restore();'
    if (!finalRendererSource.includes(original)) throw new Error('Frozen overview restoration shape changed; deferred-restore A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, '      if (!showOverview && overview.current) requestAnimationFrame(() => overview.current?.restore());')
    report.notes.push('--defer-overview-restore moves only the existing overview content-visibility restoration to the next animation frame in this frozen renderer. The normal pointer-up moveMany, all 2000 positions, links, React state and persistence still execute; the overview remains painted until the real DOM is restored. This diagnostic A/B is not a clean performance baseline or a product change.')
  }
  if (args.has('drag-lod0-overview')) {
    const drawEntry = '      const live = next?.board === board ? next : null;'
    if (!finalRendererSource.includes(drawEntry)) throw new Error('Frozen canvas draw entry changed; LOD0 overview A/B was not applied')
    finalRendererSource = finalRendererSource.replace(drawEntry, `${drawEntry}\n      const overviewActive = window.__mediaScalePaintCanvasOverview?.(live) === true;\n      if (overviewActive) return;`)
    report.notes.push('--drag-lod0-overview paints the actual visible LOD0 cards, links and selection into one canvas during a whole-selection drag in this frozen renderer. The real card DOM remains mounted and visually hidden; its position writes are skipped while the overview is active, then the normal settled draw and moveMany restore every position and edge. No nodes, selection, links or persistence are removed. This diagnostic A/B is not a clean baseline.')
  }
  if (args.has('drag-static-edge-preview')) {
    const edgeWrite = '          if (from && to && element) element.setAttribute("d", canvasEdgePath({ ...from, ...previewPoint(from, live) }, { ...to, ...previewPoint(to, live) }));'
    const staticEdgeWrite = '          if (from && to && element && !live) element.setAttribute("d", canvasEdgePath({ ...from, ...previewPoint(from, live) }, { ...to, ...previewPoint(to, live) }));'
    if (!finalRendererSource.includes(edgeWrite)) throw new Error('Frozen edge path write changed; static-edge A/B was not applied')
    finalRendererSource = finalRendererSource.replace(edgeWrite, staticEdgeWrite)
    report.notes.push('--drag-static-edge-preview skips only live SVG edge path writes in this frozen renderer copy. Node positions still move and the final settled edge paths still update; all persistence and selection behavior is unchanged. This diagnostic A/B is not a product change.')
  }
  if (args.has('drag-static-grid-preview')) {
    const gridWrite = '        if (grid.current.style.transform !== transform) grid.current.style.transform = transform;'
    const staticGridWrite = '        if (live?.kind !== "nodes" && grid.current.style.transform !== transform) grid.current.style.transform = transform;'
    if (!finalRendererSource.includes(gridWrite)) throw new Error('Frozen grid transform write changed; static-grid A/B was not applied')
    finalRendererSource = finalRendererSource.replace(gridWrite, staticGridWrite)
    report.notes.push('--drag-static-grid-preview skips only grid transform writes during node dragging in this frozen renderer copy. Camera movement still updates the grid; nodes, edges and persistence remain unchanged. This diagnostic A/B is not a product change.')
  }
  fs.writeFileSync(rendererFile, finalRendererSource)
  if (args.has('drag-composite-preview') || args.has('drag-simple-selection-paint') || args.has('drag-no-world-layer')) {
    const cssName = fs.readdirSync(rendererDirectory).find(name => /^index-.*\.css$/.test(name) && fs.readFileSync(path.join(rendererDirectory, name), 'utf8').includes('.session-canvas__node.is-selected'))
    if (!cssName) throw new Error('Frozen canvas stylesheet not found for drag-paint A/B')
    const cssFile = path.join(rendererDirectory, cssName)
    if (args.has('drag-composite-preview')) {
      fs.appendFileSync(cssFile, '\n.session-canvas__viewport.is-dragging .session-canvas__node.is-selected { will-change: transform; }\n')
      report.notes.push('--drag-composite-preview adds will-change:transform to selected cards only while dragging in this frozen copy. It is evaluated together with --drag-transform-preview; selection, edges, persistence and all 2000 positions remain unchanged.')
    }
    if (args.has('drag-no-world-layer')) {
      fs.appendFileSync(cssFile, '\n.session-canvas__viewport.is-dragging .session-canvas__world { will-change: auto; }\n')
      report.notes.push('--drag-no-world-layer removes will-change from the stationary world container only during node dragging in this frozen copy. Card movement, edge paths, grid movement, selection and persistence remain unchanged.')
    }
    if (args.has('drag-simple-selection-paint')) {
      fs.appendFileSync(cssFile, '\n.session-canvas__node.is-selected { z-index: auto !important; box-shadow: none !important; outline: 2px solid var(--accent); }\n')
      report.notes.push('--drag-simple-selection-paint replaces selected-card z-index and box-shadow with an outline only in this frozen copy. Selection, node movement, edge updates, persistence, and the visible selection indicator remain. This diagnostic A/B is not a product change.')
    }
  }
  if (args.has('defer-canvas-measure')) {
    const original = `    const { clientWidth: width2, clientHeight: height } = element;
      setSize((previous) => previous.width === width2 && previous.height === height ? previous : { width: width2, height });
    };
    measure();
    const observer2 = new ResizeObserver(measure);
    observer2.observe(element);
    return () => observer2.disconnect();
  }, []);`
    const deferred = `    const { clientWidth: width2, clientHeight: height } = element;
      setSize((previous) => previous.width === width2 && previous.height === height ? previous : { width: width2, height });
    };
    const initialMeasure = requestAnimationFrame(measure);
    const observer2 = new ResizeObserver(measure);
    observer2.observe(element);
    return () => { cancelAnimationFrame(initialMeasure); observer2.disconnect(); };
  }, []);`
    if (!finalRendererSource.includes(original)) throw new Error('Frozen canvas measurement shape changed; deferred-measure A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, deferred)
    report.notes.push('--defer-canvas-measure schedules only the initial canvas size read on the next animation frame, with cancellation on unmount. ResizeObserver, reveal consumption, media lifecycle and all persistence checks remain unchanged. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('defer-workspace-tab-measure')) {
    const original = `    const viewport = strip.getBoundingClientRect(), entry = activeEntry.getBoundingClientRect();
    const left = viewport.left + strip.clientLeft, right = left + strip.clientWidth;
    if (entry.left < left) strip.scrollLeft += entry.left - left;
    else if (entry.right > right) strip.scrollLeft += entry.right - right;
  }, [selectedResource, tab, visibleEntries.length]);`
    const deferred = `    const frame = requestAnimationFrame(() => {
      if (!strip.isConnected || !activeEntry.isConnected) return;
      const viewport = strip.getBoundingClientRect(), entry = activeEntry.getBoundingClientRect();
      const left = viewport.left + strip.clientLeft, right = left + strip.clientWidth;
      if (entry.left < left) strip.scrollLeft += entry.left - left;
      else if (entry.right > right) strip.scrollLeft += entry.right - right;
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedResource, tab, visibleEntries.length]);`
    if (!finalRendererSource.includes(original)) throw new Error('Frozen workspace tab measurement shape changed; deferred-tab-measure A/B was not applied')
    finalRendererSource = finalRendererSource.replace(original, deferred)
    report.notes.push('--defer-workspace-tab-measure schedules only the selected workspace tab horizontal reveal measurement on the next animation frame, with stale-element and unmount cancellation. Tab activation, horizontal scrolling, canvas reveal and media lifecycle remain unchanged. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('keep-canvas-mounted')) {
    const mounted = 'id === "canvas" ? active2 ? canvas?.ready ?'
    const retained = 'id === "canvas" ? (active2 || globalThis.__mediaCanvasOpened) ? canvas?.ready ? (globalThis.__mediaCanvasOpened = true,'
    if (!finalRendererSource.includes(mounted)) throw new Error('Frozen canvas mount shape changed; keep-mounted A/B was not applied')
    finalRendererSource = finalRendererSource.replace(mounted, retained)
    report.notes.push('--keep-canvas-mounted retains an already-opened canvas while its hidden/inert workspace pane is inactive. Session replacement, pane close and normal unmount remain intact. This diagnostic A/B is not a clean baseline or a product change.')
  }
  if (args.has('media-proxy-correlation')) {
    const mainFile = path.join(appRoot, 'out/main/index.js')
    const mainSource = fs.readFileSync(mainFile, 'utf8')
    let instrumented = mainSource
    const replaceMain = (original, replacement) => {
      if (!instrumented.includes(original)) throw new Error(`Frozen media protocol shape changed: ${original.slice(0, 100)}`)
      instrumented = instrumented.replace(original, replacement)
    }
    replaceMain('    let token = "";', `    const mediaCorrelationStartedAt = performance.now();
    const mediaCorrelationId = globalThis.__mediaScaleMainRequestSequence = (globalThis.__mediaScaleMainRequestSequence ?? 0) + 1;
    const mediaCorrelation = (event, details = {}) => console.info('[media-scale-media-proxy] ' + JSON.stringify({ id: mediaCorrelationId, event, wallTime: Date.now(), elapsedMs: performance.now() - mediaCorrelationStartedAt, asset: node_crypto.createHash('sha256').update(request2.url).digest('hex').slice(0, 12), range: request2.headers.get('range'), method: request2.method, rendererAborted: request2.signal.aborted, engineAborted: engineHost.requestSignal.aborted, upstreamStatus: globalThis.__mediaScaleUpstreamStatuses?.get(mediaCorrelationId) ?? null, ...details }));
    request2.signal.addEventListener('abort', () => mediaCorrelation('renderer-abort'), { once: true });
    mediaCorrelation('request');
    let token = "";`)
    replaceMain('      const upstreamSignal = request2.signal ?', `      mediaCorrelation('upstream-start');
      const upstreamSignal = request2.signal ?`)
    replaceMain('      const responseHeaders = new Headers();', `      globalThis.__mediaScaleUpstreamStatuses ??= new Map();
      globalThis.__mediaScaleUpstreamStatuses.set(mediaCorrelationId, upstream.status);
      mediaCorrelation('upstream-response');
      const mediaReader = upstream.body?.getReader();
      let mediaBodyBytes = 0;
      let mediaBodyCancelled = false;
      const mediaBody = mediaReader ? new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await mediaReader.read();
            if (mediaBodyCancelled) return;
            if (done) { mediaCorrelation('body-end', { bytes: mediaBodyBytes }); controller.close(); return; }
            mediaBodyBytes += value.byteLength;
            controller.enqueue(value);
          } catch (error) {
            if (mediaBodyCancelled) return;
            mediaCorrelation('body-error', { bytes: mediaBodyBytes, error: String(error) });
            controller.error(error);
          }
        },
        async cancel(reason) {
          mediaBodyCancelled = true;
          mediaCorrelation('body-cancel', { bytes: mediaBodyBytes, reason: String(reason) });
          await mediaReader.cancel(reason);
          mediaCorrelation('upstream-body-cancelled', { bytes: mediaBodyBytes });
        }
      }) : null;
      const responseHeaders = new Headers();`)
    replaceMain('      return new Response(request2.method === "HEAD" ? null : upstream.body, {', '      return new Response(request2.method === "HEAD" ? null : mediaBody, {')
    replaceMain('        console.info("[media-stream] request cancelled by renderer");', `        mediaCorrelation('renderer-catch');`)
    replaceMain('        message: error instanceof Error ? error.message : String(error),', `        message: error instanceof Error ? error.message : String(error),
        mediaCorrelationId,
        mediaCorrelationAsset: node_crypto.createHash('sha256').update(request2.url).digest('hex').slice(0, 12),`)
    fs.writeFileSync(mainFile, instrumented)
    report.notes.push('--media-proxy-correlation instruments only the frozen main-process protocol handler. It records a local sequence, a one-way URL hash, Range, upstream response and abort timing; authorization tokens and workspace paths are not logged. This is a diagnostic run, not a clean performance baseline or a product change.')
  }
  if (args.has('bridge-timing')) {
  const mainFile = path.join(appRoot, 'out/main/index.js')
  const mainSource = fs.readFileSync(mainFile, 'utf8')
  const mainOriginal = `electron.ipcMain.handle(IPC.invoke.canvasBoardWrite, (event, key, serialized) => {
    assertTrustedRenderer(event, "画布保存");
    if (typeof key !== "string" || key.length > 256 || typeof serialized !== "string") throw new Error("画布内容无效");
    return canvasBoardStore.write(key, serialized);
  });`
  if (!mainSource.includes(mainOriginal)) throw new Error('Frozen main canvasBoardWrite handler shape changed; bridge instrumentation was not applied')
  const mainReplacement = `electron.ipcMain.handle(IPC.invoke.canvasBoardWrite, (event, key, serialized) => {
    assertTrustedRenderer(event, "画布保存");
    if (typeof key !== "string" || key.length > 256 || typeof serialized !== "string") throw new Error("画布内容无效");
    const at = Date.now();
    console.log('[media-scale-main] ' + JSON.stringify({ operation: 'write-received', at, serializedBytes: serialized.length }));
    const pending = canvasBoardStore.write(key, serialized);
    void pending.then(
      () => console.log('[media-scale-main] ' + JSON.stringify({ operation: 'write-durable', at, elapsedMs: Date.now() - at, serializedBytes: serialized.length })),
      error => console.log('[media-scale-main] ' + JSON.stringify({ operation: 'write-failed', at, elapsedMs: Date.now() - at, error: String(error) }))
    );
    return pending;
  });`
  fs.writeFileSync(mainFile, mainSource.replace(mainOriginal, mainReplacement))
  report.notes.push('--bridge-timing instruments only this run\'s frozen preload and main-process copies; production source and out/ are unchanged. These diagnostic launches are not clean performance baselines.')
  }
}
async function launchApp({ seed } = {}) {
  const timings = []
  const launchWallStarted = Date.now()
  const launchStarted = performance.now()
  const markLaunch = step => timings.push({ step, elapsedMs: performance.now() - launchStarted })
  currentPhase = 'launch'
  if (seed || args.has('canvas-all-visible')) {
    seed ??= inside(String(args.get('canvas-all-visible')))
    const snapshot = JSON.parse(fs.readFileSync(seed, 'utf8'))
    if (snapshot.v !== 1 || snapshot.nodes?.length !== 2000) throw new Error('The all-visible fixture must contain 2000 real persisted nodes')
    const key = 'aether.work.canvas.v1:' + JSON.stringify(['remote:' + origin, sessionId])
    fs.mkdirSync(path.join(profile, 'canvas-boards'), { recursive: true })
    fs.writeFileSync(path.join(profile, 'canvas-boards', `${hash(key)}.json`), JSON.stringify(snapshot))
  }
  if (args.has('first-document-seed')) {
    const htmlFile = path.join(appRoot, 'out/renderer/index.html')
    const html = fs.readFileSync(htmlFile, 'utf8')
    const task = { id: sessionId, title: '真实大媒体压力基线', status: 'done', draft: '', mentions: [], createdAt: Date.now(), updatedAt: Date.now(), workspacePath: workspace, modelId, attachments: [], sources: [] }
    const seedScript = `<script>localStorage.setItem(${JSON.stringify('aether.work.state.v1:' + encodeURIComponent('remote:' + origin))}, ${JSON.stringify(JSON.stringify({ tasks: [task], activeTaskId: sessionId, homeDraft: '', homeSources: [] }))});localStorage.setItem('aether.work.view.v1', ${JSON.stringify(JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 60 }))});</script>`
    if (!html.includes('<head>')) throw new Error('Frozen renderer HTML head not found; first-document seed was not applied')
    fs.writeFileSync(htmlFile, html.replace('<head>', '<head>' + seedScript))
    report.notes.push('--first-document-seed writes only the isolated fixture session into the frozen renderer HTML before application code runs. It removes the test-only reload; no product source or normal user startup path is changed. This is a launch-cost diagnostic control, not a clean product baseline.')
  }
  const { _electron: electron } = await import('@playwright/test')
  const navigationEvents = []
  launchSequence += 1
  markMediaLifecycle('launching')
  report.launchNavigation ??= []
  report.launchNavigation.push(navigationEvents)
  app = await electron.launch({ args: [path.join(appRoot, 'out/main/index.js'), '--user-data-dir=' + profile], cwd: root, env: { ...cleanEnv(), AETHER_IDE_REMOTE_INSTANCE_TOKEN: token, AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL: origin, AETHER_GLOBAL_DIR: path.join(fixture, 'desktop-global') }, timeout: 60000 })
  markLaunch('electron-launched')
  let mainLog = ''
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', bytes => {
    mainLog += bytes.toString()
    const lines = mainLog.split(/\r?\n/)
    mainLog = lines.pop() ?? ''
    for (const line of lines) {
      if (line.includes('[media-stream]') || line.includes('[media-scale-media-proxy]')) {
        report.mediaProxyEvents ??= []
        report.mediaProxyEvents.push({ ...mediaEventContext(), message: line.replace(/aether-media:\/\/asset\/[a-zA-Z0-9_-]+/g, 'aether-media://asset/<redacted>').slice(0, 3000) })
      }
      if (line.includes('[media-scale-main]') || line.includes('[media-scale-renderer]') || line.includes('[media-scale-bridge]') || line.includes('[media-scale-thumbnail]')) {
        if (line.includes('[media-scale-main]') || line.includes('[media-scale-bridge]')) recordCanvasWrite(line)
        const event = { ...mediaEventContext(), message: line.slice(0, 3000) }
        if (line.includes('[media-scale-bridge]')) {
          report.rendererBridgeEvents ??= []
          report.rendererBridgeEvents.push(event)
        } else {
          report.mainBridgeEvents ??= []
          report.mainBridgeEvents.push(event)
        }
      }
    }
  })
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) {
      for (const event of ['show', 'hide', 'ready-to-show', 'unresponsive', 'responsive']) window.on(event, () => console.log(`[launch-window] ${event}`))
      for (const event of ['did-start-loading', 'did-finish-load', 'did-fail-load', 'dom-ready', 'render-process-gone']) window.webContents.on(event, (...details) => console.log(`[launch-renderer] ${event} ${JSON.stringify(details.slice(1))}`))
      window.webContents.on('console-message', event => console.log(`[launch-renderer-console] ${JSON.stringify({ level: event.level, message: event.message.slice(0, 2000), sourceId: event.sourceId, lineNumber: event.lineNumber })}`))
    }
  }).catch(error => {
    report.launchDiagnostics ??= []
    report.launchDiagnostics.push({ at: new Date().toISOString(), signal: 'install-native-observers', error: String(error) })
  })
  page = await app.firstWindow()
  markLaunch('first-window')
  for (const event of ['framenavigated', 'requestfailed', 'response']) page.on(event, value => {
    if (navigationEvents.length >= 100) return
    navigationEvents.push(event === 'framenavigated'
      ? { event, url: value.url() }
      : event === 'requestfailed'
        ? { event, url: value.url(), failure: value.failure() }
        : { event, url: value.url(), status: value.status() })
  })
  await captureLaunchState('first-window')
  page.on('console', message => {
    if (message.text().includes('[media-scale-thumbnail]')) {
      report.thumbnailTimingEvents ??= []
      report.thumbnailTimingEvents.push({ ...mediaEventContext(), source: 'renderer-console', message: message.text().slice(0, 3000) })
    }
    if (message.text().includes('[media-scale-renderer]')) {
      report.rendererBridgeEvents ??= []
      report.rendererBridgeEvents.push({ ...mediaEventContext(), message: message.text().slice(0, 3000) })
      if (args.has('launch-content-markers')) {
        const text = message.text().slice('[media-scale-renderer] '.length)
        const event = JSON.parse(text)
        report.launchContentMarks ??= []
        report.launchContentMarks.push({ launch: launchSequence, operation: event.operation, elapsedMs: event.wallTime - launchWallStarted, pageAt: event.at })
      }
    }
    if (message.type() === 'error' || message.type() === 'warning') {
      report.rendererConsole ??= []
      report.rendererConsole.push({ type: message.type(), text: message.text().slice(0, 2000) })
    }
  })
  page.on('pageerror', error => report.errors.push(error.message)); page.on('crash', () => report.errors.push('Renderer crashed'))
  const mediaUrl = url => url.startsWith('aether-media:') ? 'aether-media://asset/<redacted>' : url
  page.on('request', request => {
    if (!request.url().startsWith('aether-media:')) return
    const state = mediaRequestId(request)
    state.started = { ...mediaEventContext(), asset: hash(request.url()).slice(0, 12), range: request.headers().range ?? null,
      method: request.method(), resourceType: request.resourceType() }
  })
  page.on('requestfailed', request => {
    const state = mediaRequestId(request)
    report.requestFailures.push({ ...mediaEventContext(), url: mediaUrl(request.url()), error: request.failure()?.errorText,
      ...(request.url().startsWith('aether-media:') ? { requestId: state.id, asset: state.started?.asset,
        range: state.started?.range ?? null, responseStatus: state.responseStatus ?? null,
        requestStartedAt: state.started?.at ?? null, requestPhase: state.started?.phase ?? null } : {}) })
  })
  page.on('response', response => {
    if (response.status() >= 400 && !/favicon/.test(response.url())) report.httpErrors.push({ ...mediaEventContext(), status: response.status(), url: mediaUrl(response.url()) })
    if (response.url().startsWith('aether-media:')) {
      const state = mediaRequestId(response.request())
      state.responseStatus = response.status()
      state.responseAt = Date.now()
      report.mediaStreams ??= []
      report.mediaStreams.push({ ...mediaEventContext(), requestId: state.id, asset: state.started?.asset,
        status: response.status(), range: response.request().headers().range ?? null, contentRange: response.headers()['content-range'] ?? null })
    }
  })
  report.launchStorage ??= []
  report.launchStorage.push(await page.evaluate(() => Object.fromEntries(Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index)
    return [key, localStorage.getItem(key)?.length ?? 0]
  }))))
  // Each isolated fixture launch has a fresh loopback port. Retired source keys
  // would otherwise accumulate until the real session can no longer be seeded.
  const staleKeys = await page.evaluate(() => Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter(key => /^(?:aether:lastSessionId:|aether\.work\.state\.v1:)remote%3Ahttp%3A%2F%2F127\.0\.0\.1%3A/.test(key ?? '')))
  report.fixtureStorageCleanup ??= []
  report.fixtureStorageCleanup.push({ removedKeys: staleKeys, currentSource: 'remote:' + origin })
  markLaunch('fixture-storage-observed')
  await page.addInitScript(({ key, task, staleKeys: retired, firstDocument }) => {
    for (const retiredKey of retired) if (retiredKey !== key) localStorage.removeItem(retiredKey)
    if (firstDocument) return
    localStorage.setItem(key, JSON.stringify({ tasks: [task], activeTaskId: task.id, homeDraft: '', homeSources: [] }))
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 60 }))
  }, { key: 'aether.work.state.v1:' + encodeURIComponent('remote:' + origin), task: { id: sessionId, title: '真实大媒体压力基线', status: 'done', draft: '', mentions: [], createdAt: Date.now(), updatedAt: Date.now(), workspacePath: workspace, modelId, attachments: [], sources: [] }, staleKeys, firstDocument: args.has('first-document-seed') })
  markLaunch('fixture-seed-installed')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1920, 1200))
  const launchProfile = args.has('launch-cpu-profile') ? await startCpuProfile(`launch-${launchSequence}`) : null
  if (args.has('first-document-seed')) {
    await waitForSessionContentInteractive(markLaunch)
    markLaunch('session-content-interactive')
  }
  await finishCpuProfile(launchProfile)
  await waitForEngineReady()
  markLaunch('first-document-engine-ready')
  // The first document may finish before Playwright installs init scripts. Reload
  // after seeding so the real state owner adopts this isolated persisted session.
  if (!args.has('first-document-seed')) await page.reload()
  markLaunch('reload-returned')
  await waitForEngineReady()
  markLaunch('reloaded-engine-ready')
  const row = page.locator(`.work-sidebar__task-row[data-task-id="${sessionId}"]`)
  await row.waitFor({ timeout: 30000 })
  markLaunch('session-listed')
  await row.locator('.work-sidebar__task').click()
  markLaunch('session-clicked')
  await page.locator(`.work-sidebar__task-row[data-task-id="${sessionId}"][data-selected]`).waitFor({ timeout: 30000 })
  markLaunch('session-selected')
  if (!args.has('first-document-seed')) {
    await waitForSessionContentInteractive(markLaunch)
    markLaunch('session-content-interactive')
  }
  report.launchTimings ??= []
  report.launchTimings.push({ launch: launchSequence, steps: timings })
  markMediaLifecycle('active')
  await startSampling()
}
async function startSampling() {
  await page.evaluate(() => {
    window.__mediaScaleBoardWrites = []
    const frames = [], tasks = [], events = [], marks = []; let previous, raf, paused = false, supported = PerformanceObserver.supportedEntryTypes.includes('longtask')
    const recordTask = entry => { if (!paused) tasks.push({ duration: entry.duration, startTime: entry.startTime, attribution: entry.attribution?.map(item => ({ name: item.name, containerType: item.containerType, containerName: item.containerName, containerId: item.containerId, containerSrc: item.containerSrc })) }) }
    const observer = supported ? new PerformanceObserver(list => { for (const entry of list.getEntries()) recordTask(entry) }) : null
    observer?.observe({ type: 'longtask' })
    const recordPointer = event => { if (!paused) events.push({ type: event.type, at: performance.now() }) }
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'scroll']) window.addEventListener(type, recordPointer, true)
    const tick = now => { if (previous !== undefined) frames.push({ startTime: previous, endTime: now, duration: now - previous }); previous = now; raf = requestAnimationFrame(tick) }
    raf = requestAnimationFrame(tick)
    window.__mediaScale = {
      pause() {
        paused = true
        cancelAnimationFrame(raf)
        previous = undefined
        observer?.takeRecords()
      },
      resume() {
        previous = undefined
        raf = requestAnimationFrame(tick)
        paused = false
      },
      mark(name, details) {
        marks.push({ name, at: performance.now(), ...(details === undefined ? {} : { details }) })
      },
      stop() {
        cancelAnimationFrame(raf)
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'scroll']) window.removeEventListener(type, recordPointer, true)
        if (observer) { for (const entry of observer.takeRecords()) recordTask(entry); observer.disconnect() }
        return { frames, events, marks, tasks, boardWrites: window.__mediaScaleBoardWrites ?? [], supported, timeOrigin: performance.timeOrigin }
      }
    }
  })
}
async function startCpuProfile(name) {
  if (!args.has('cpu-profile') && !args.has('launch-cpu-profile')) return null
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.setSamplingInterval', { interval: 1000 })
  await cdp.send('Profiler.start')
  // Profiler samples use the browser monotonic clock, not navigation-relative
  // performance.now(). Anchor both ends before attributing a Long Task to a stack.
  const { metrics } = await cdp.send('Performance.getMetrics')
  const pageNowMs = await page.evaluate(() => performance.now())
  const monotonicNowMs = metrics.find(item => item.name === 'Timestamp').value * 1000
  return { cdp, name, started: performance.now(), clockOffsetUs: (monotonicNowMs - pageNowMs) * 1000,
    timeOrigin: await page.evaluate(() => performance.timeOrigin) }
}
async function startRenderTrace(name) {
  if (!args.has('render-trace')) return null
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const { metrics } = await cdp.send('Performance.getMetrics')
  const pageNowMs = await page.evaluate(() => performance.now())
  const monotonicNowMs = metrics.find(item => item.name === 'Timestamp').value * 1000
  await cdp.send('Tracing.start', {
    categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,cc,scheduler',
    transferMode: 'ReturnAsStream'
  })
  const timeOrigin = await page.evaluate(() => performance.timeOrigin)
  return { cdp, name, timeOrigin, clockOffsetUs: (monotonicNowMs - pageNowMs) * 1000 }
}
async function finishRenderTrace(trace) {
  if (!trace) return
  const { cdp } = trace
  try {
    const complete = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve))
    await cdp.send('Tracing.end')
    const { stream } = await complete
    let serialized = ''
    while (true) {
      const chunk = await cdp.send('IO.read', { handle: stream })
      serialized += chunk.data
      if (chunk.eof) break
    }
    await cdp.send('IO.close', { handle: stream })
    const events = JSON.parse(serialized).traceEvents
    const names = /^(RunTask|ThreadControllerImpl::RunTask|ActivateLayerTree|BeginFrame|BeginMainThreadFrame|DrawFrame|DropFrame|RequestMainThreadFrame|NeedsBeginFrameChanged|Animation|FunctionCall|EventDispatch|UpdateLayoutTree|Layout|Paint|RasterTask|CompositeLayers|Commit|HitTest|ScheduleStyleRecalculation|FireAnimationFrame|RequestAnimationFrame|CancelAnimationFrame|SetLayerTreeHostSinkNeedsBeginFrame)$/
    const timeline = events.filter(event => names.test(event.name) && event.dur && event.dur >= 100)
      .map(event => ({ name: event.name, category: event.cat, pid: event.pid, tid: event.tid, startUs: event.ts, durationUs: event.dur, args: event.args }))
    const pathName = path.join(fixture, `logs/trace-${trace.name}${args.has('trace-tag') ? '-' + args.get('trace-tag') : ''}.json`)
    json(pathName, { timeOrigin: trace.timeOrigin, clockOffsetUs: trace.clockOffsetUs, events: timeline })
    // These trace categories do not include network events. Retain the raw
    // rendering trace so task nesting and native-call arguments can be checked.
    json(pathName.replace(/\.json$/, '-raw.json'), JSON.parse(serialized))
    const marks = (report.mediaPlaybackSteps ?? []).filter(mark => `${mark.cache}-${mark.sample}-canvas-media-playback` === trace.name)
    const longTasks = timeline.filter(event => event.name === 'RunTask' && event.durationUs >= 50000)
      .map(event => {
        const at = (event.startUs - trace.clockOffsetUs) / 1000
        let step = null
        for (const mark of marks) if (mark.pageNowMs <= at && (!step || mark.pageNowMs > step.pageNowMs)) step = mark
        return { ...event, pageStartMs: at, step: step ? { step: step.step, kind: step.kind, index: step.index, elapsedSinceStepMs: at - step.pageNowMs } : null }
      })
    json(pathName.replace(/\.json$/, '-long-tasks.json'), { clockOffsetUs: trace.clockOffsetUs, marks, longTasks })
    report.renderTraces ??= []
    report.renderTraces.push({ name: trace.name, timeOrigin: trace.timeOrigin, clockOffsetUs: trace.clockOffsetUs, file: path.relative(fixture, pathName), retainedEventCount: timeline.length, rawEventCount: events.length, longTaskCount: longTasks.length, filter: 'Timeline/rendering events with duration >= 0.1ms; RunTask >=50ms is aligned to probe marks using the browser monotonic clock, not navigation timeOrigin.' })
    save()
  } finally { await cdp.detach() }
}
async function finishCpuProfile(profile) {
  if (!profile) return
  try {
    const { profile: cpu } = await profile.cdp.send('Profiler.stop')
    const { metrics } = await profile.cdp.send('Performance.getMetrics')
    const pageNowMs = await page.evaluate(() => performance.now())
    const monotonicNowMs = metrics.find(item => item.name === 'Timestamp').value * 1000
    const clockOffsetUs = (monotonicNowMs - pageNowMs) * 1000
    const samples = new Map()
    for (let index = 0; index < cpu.samples.length; index++) {
      const duration = cpu.timeDeltas[index + 1] ?? cpu.timeDeltas[index] ?? 0
      const node = cpu.nodes.find(node => node.id === cpu.samples[index])
      if (!node) continue
      const frame = node.callFrame
      const key = `${frame.functionName || '(anonymous)'} @ ${frame.url}:${frame.lineNumber + 1}`
      samples.set(key, (samples.get(key) ?? 0) + duration)
    }
    const result = { phase: profile.name, elapsedMs: performance.now() - profile.started, timeOrigin: profile.timeOrigin,
      started: profile.started, clockOffsetUs: profile.clockOffsetUs, endClockOffsetUs: clockOffsetUs,
      topSelfTime: [...samples].map(([frame, selfTimeUs]) => ({ frame, selfTimeUs })).sort((a, b) => b.selfTimeUs - a.selfTimeUs).slice(0, 40) }
    report.cpuProfiles ??= []
    report.cpuProfiles.push(result)
    // Persist the clock anchor beside each profile; early exits may omit report.cpuProfiles.
    json(path.join(fixture, `logs/cpu-${profile.name}.meta.json`), { ...result, profileStartTime: cpu.startTime, profileEndTime: cpu.endTime })
    json(path.join(fixture, `logs/cpu-${profile.name}.json`), cpu)
    save()
    console.log(JSON.stringify({ cpuProfile: profile.name, topSelfTime: result.topSelfTime.slice(0, 12) }))
  } finally { await profile.cdp.detach() }
}
async function markSampling(name, details) {
  await page.evaluate(({ name, details }) => window.__mediaScale.mark(name, details), { name, details })
}
async function finishPhase(name, started, details) {
  const sampling = await page.evaluate(() => window.__mediaScale.stop())
  const windows = sampling.marks.map((mark, index) => {
    const end = sampling.marks[index + 1]?.at ?? Infinity
    const frames = sampling.frames.filter(frame => frame.startTime >= mark.at && frame.startTime < end)
    const tasks = sampling.tasks.filter(task => task.startTime >= mark.at && task.startTime < end)
    return { name: mark.name, details: mark.details, startMs: mark.at, endMs: Number.isFinite(end) ? end : null,
      rafIntervals: summary(frames.map(frame => frame.duration)), rafOutliers: frames.filter(frame => frame.duration > 34),
      pointerEvents: sampling.events.filter(event => event.at >= mark.at && event.at < end),
      longTasks: { ...summary(tasks.map(task => task.duration)), totalMs: tasks.reduce((total, task) => total + task.duration, 0), entries: tasks } }
  })
  currentPhase = name
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Performance.enable')
    const { metrics } = await cdp.send('Performance.getMetrics'), dom = await cdp.send('Memory.getDOMCounters')
    const connected = await page.evaluate(() => ({ elements: document.getElementsByTagName('*').length, images: document.images.length, videos: document.querySelectorAll('video').length, audios: document.querySelectorAll('audio').length, canvasNodes: document.querySelectorAll('[data-canvas-node]').length }))
    const publicationSyncs = args.has('count-publication-sync') || args.has('coalesce-background-publications') ? await page.evaluate(() => ({
      syncs: globalThis.__mediaScalePublicationSyncs ?? 0,
      deferred: globalThis.__mediaScaleDeferredPublications ?? 0,
      flushes: globalThis.__mediaScaleDeferredPublicationFlushes ?? 0,
      explicitFlushes: globalThis.__mediaScalePublicationExplicitFlushes ?? 0,
      restorationCompletions: globalThis.__mediaScalePublicationRestorationCompletions ?? 0
    })) : null
    const processes = await app.evaluate(({ app }) => app.getAppMetrics().map(item => ({ type: item.type, pid: item.pid, memory: item.memory })))
    const phase = { name, elapsedMs: performance.now() - started, timeOrigin: sampling.timeOrigin, rafIntervals: summary(sampling.frames.map(frame => frame.duration)), rafOutliers: sampling.frames.filter(frame => frame.duration > 34), pointerEvents: sampling.events, boardWrites: sampling.boardWrites, windows, publicationSyncs, longTasks: sampling.supported ? { ...summary(sampling.tasks.map(task => task.duration)), totalMs: sampling.tasks.reduce((a, b) => a + b.duration, 0), entries: sampling.tasks } : null, details, jsHeapUsedBytes: metrics.find(item => item.name === 'JSHeapUsedSize')?.value ?? null, jsHeapTotalBytes: metrics.find(item => item.name === 'JSHeapTotalSize')?.value ?? null, dom, connected, processes, processMemoryUnit: 'KiB', note: 'rAF gaps are scheduling proxies, not FPS/INP. No forced GC.' }
    if (name.endsWith('-canvas-multi-drag')) {
      // CDP/trace startup and fixture hit-testing may precede the first move.
      // Preserve that raw window, but report actual pointer travel separately.
      const first = sampling.events.find(event => event.type === 'pointermove')?.at
      const last = sampling.events.at(-1)?.at
      if (first !== undefined && last !== undefined) {
        const within = at => at >= first && at <= last
        const frames = sampling.frames.filter(frame => frame.endTime >= first && frame.startTime <= last)
        const tasks = sampling.tasks.filter(task => within(task.startTime))
        phase.pointerTravel = { firstPointerMoveAt: first, lastPointerEventAt: last,
          rafIntervals: summary(frames.map(frame => frame.duration)), rafOutliers: frames.filter(frame => frame.duration > 34),
          longTasks: sampling.supported ? { ...summary(tasks.map(task => task.duration)), totalMs: tasks.reduce((total, task) => total + task.duration, 0), entries: tasks } : null }
      }
    }
    report.phases.push(phase); save(); console.log(JSON.stringify({ phase: name, elapsedMs: phase.elapsedMs, details, pointerTravel: phase.pointerTravel })); return phase
  } finally { await cdp.detach() }
}
async function closeMenus() {
  const menus = page.getByRole('menu')
  if (await menus.count()) {
    await page.keyboard.press('Escape')
    await menus.waitFor({ state: 'hidden', timeout: 10000 })
  }
}
async function showWorkspace(name) {
  await closeMenus()
  const label = name === '成果' ? '交付成果' : name
  const tabs = page.getByRole('tablist', { name: '已打开的工作区', exact: true })
  const tab = tabs.getByRole('tab', { name: label, exact: true })
  if (await tab.count()) {
    await tab.click()
    await page.waitForFunction(label => document.querySelector('[role="tablist"][aria-label="已打开的工作区"] [role="tab"][aria-selected="true"]')?.textContent === label, label)
    if (await page.locator('.work-mobile-tabs').isVisible()) {
      const pane = page.locator('.work-mobile-tabs').getByRole('button', { name: '工作区', exact: true })
      if (await pane.getAttribute('aria-pressed') !== 'true') await pane.click()
    }
    return
  }
  const more = page.getByRole('button', { name: '更多工作区', exact: true })
  await more.click()
  if (await more.getAttribute('aria-expanded') !== 'true') await more.click()
  const menu = page.getByRole('menu', { name: '更多工作区', exact: true }), item = menu.getByRole('menuitem', { name: new RegExp('^' + label) })
  if (await item.count()) await item.click()
  else {
    await closeMenus()
    await page.locator('.menu-bar__menus').getByRole('button', { name: '查看', exact: true }).click()
    const workspace = page.getByRole('menu', { name: '查看', exact: true }).getByRole('menuitem', { name: '工作区', exact: true })
    await workspace.focus()
    await workspace.press('ArrowRight')
    const submenu = page.getByRole('menu', { name: '工作区', exact: true })
    await submenu.getByRole('menuitem', { name: label, exact: true }).click()
  }
  await closeMenus()
}
async function uploadMedia() {
  if (requested.generatedMedia) return { skipped: true, reason: 'Using published generated media, not a duplicate upload' }
  if (!manifest.videos.length && !manifest.audio.length) return { skipped: true, reason: manifest.capabilityMissing ?? 'No media requested' }
  return page.evaluate(async ({ sessionId, files }) => {
    const result = [], expectedEngine = await window.aether.engine.getSnapshot()
    for (const item of files) {
      const bytes = await window.aether.engine.readWorkspaceAttachment({ expectedEngine, sessionId, path: item.name })
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength) { result.push({ name: item.name, error: 'No workspace attachment bytes' }); continue }
      const uploaded = await window.aether.engine.upload({ expectedEngine, path: `/media/assets/upload?sessionId=${encodeURIComponent(sessionId)}&kind=${item.kind}&role=uploaded&name=${encodeURIComponent(item.name)}`, fileName: item.name, type: item.kind === 'video' ? 'video/mp4' : 'audio/wav', data: bytes, fields: { sessionId, kind: item.kind, role: 'uploaded' } })
      result.push(uploaded.ok ? uploaded.data : { name: item.name, error: uploaded.message })
    }
    return result
  }, { sessionId, files: [...manifest.videos.map(item => ({ ...item, kind: 'video' })), ...manifest.audio.map(item => ({ ...item, kind: 'audio' }))] })
}
async function focusCanvasMedia(publication, mark) {
  const index = report.generatedMedia.filter(item => item.kind === publication.kind).findIndex(item => item.sha256 === publication.sha256)
  const step = step => mark?.(step, publication.kind, index)
  await page.keyboard.press('Escape')
  await showWorkspace('成果')
  await step('focus-artifacts-open')
  const mediaToggle = page.getByTestId('toggle-media-deliverables')
  const mediaList = page.locator('.work-artifacts-workspace__media-list')
  if (!await mediaList.count()) await mediaToggle.click()
  await mediaList.waitFor({ timeout: 30000 })
  const result = mediaList.locator(`[data-final-result-run="${publication.runId}"]`)
    .filter({ has: page.locator(`[data-media-asset-id="${publication.assetId}"]`) })
  const revealButton = result.getByRole('button', { name: /^在画布中查看 /, exact: false })
  await revealButton.waitFor({ timeout: 90000 })
  const label = (await revealButton.getAttribute('aria-label'))?.replace('在画布中查看 ', `${publication.kind === 'video' ? '视频' : '音频'}：`)
  if (!label) throw new Error('Published media has no canvas action label')
  await step('focus-reveal-click-start')
  await revealButton.click().catch(async error => {
    report.mediaPublicationDiagnostic = {
      publication,
      results: await page.locator('.work-artifacts-workspace [data-final-result-run]').evaluateAll(nodes => nodes.map(node => ({
        runId: node.getAttribute('data-final-result-run'),
        buttons: [...node.querySelectorAll('button')].map(button => ({ label: button.getAttribute('aria-label'), text: button.textContent, disabled: button.disabled })),
        players: [...node.querySelectorAll('[data-media-asset-id]')].map(player => player.getAttribute('data-media-asset-id'))
      })))
    }
    save()
    throw error
  })
  await step('focus-canvas-tab-start')
  await showWorkspace('AI 画布')
  await step('focus-media-ready-wait')
  const card = page.locator(`.session-canvas__node.is-selected[data-canvas-node="media"][aria-label="${label}"]`)
  await card.waitFor({ timeout: 30000 })
  await page.waitForFunction(({ kind, label }) => {
    const card = document.querySelector(`.session-canvas__node.is-selected[data-canvas-node="media"][aria-label="${label}"]`)
    const element = card?.querySelector(kind === 'video' ? 'video[src]' : 'audio[src]')
    return element && element.readyState >= 1 && Number.isFinite(element.duration) && element.duration > 0
  }, { kind: publication.kind, label }, { timeout: 30000 }).catch(async error => {
    report.mediaFocusDiagnostic = await page.evaluate(() => ({
      world: document.querySelector('.session-canvas__world')?.getAttribute('style'),
      cards: [...document.querySelectorAll('[data-canvas-node="media"]')].map(card => ({
        label: card.getAttribute('aria-label'), selected: card.classList.contains('is-selected'),
        lod: card.getAttribute('data-canvas-lod'), rect: card.getBoundingClientRect().toJSON(),
        text: card.textContent,
        media: [...card.querySelectorAll('video,audio')].map(node => ({ src: node.getAttribute('src'), readyState: node.readyState, duration: node.duration, error: node.error?.message ?? null }))
      })),
      toasts: [...document.querySelectorAll('[role="status"],[role="alert"]')].map(node => node.textContent)
    }))
    save()
    throw error
  })
  return card
}
async function mediaPositionDiagnostic(card) {
  return card.evaluate(card => {
    const key = Object.keys(card).find(key => key.startsWith('__reactFiber$'))
    let fiber = key ? card[key] : null, positions
    while (fiber) {
      if (fiber.memoizedProps?.positions instanceof Map) {
        positions = [...fiber.memoizedProps.positions]
        break
      }
      fiber = fiber.return
    }
    return {
      label: card.getAttribute('aria-label'), positions,
      media: [...card.querySelectorAll('video,audio')].map(node => ({ currentTime: node.currentTime, paused: node.paused, src: node.getAttribute('src') }))
    }
  })
}
async function verifyCanvasMediaPlayback(cache, sample) {
  const checks = []
  const mediaStreamStart = report.mediaStreams?.length ?? 0
  const start = performance.now()
  const profile = await startCpuProfile(`${cache}-${sample}-canvas-media-playback`)
  const trace = await startRenderTrace(`${cache}-${sample}-canvas-media-playback`)
  const mark = async (step, kind, index) => {
    currentPhase = `canvas-media-${step}:${kind}:${index}`
    report.mediaPlaybackSteps ??= []
    const previous = [...report.mediaPlaybackSteps].reverse().find(item => item.cache === cache && item.sample === sample)
    report.mediaPlaybackSteps.push({ cache, sample, kind, index, step, elapsedSincePreviousMs: previous ? performance.now() - previous.wallStarted : null,
      wallStarted: performance.now(), pageNowMs: await page.evaluate(() => performance.now()) })
    if (trace) save()
  }
  const publications = ['video', 'audio'].flatMap(kind => {
    const items = report.generatedMedia.filter(item => item.kind === kind)
    return [...new Set([0, Math.floor(items.length / 2), items.length - 1])].filter(index => index >= 0).map(index => items[index])
  })
  for (const publication of publications) {
    const { kind, sha256 } = publication
    const index = report.generatedMedia.filter(item => item.kind === kind).findIndex(item => item.sha256 === sha256)
    await mark('focus', kind, index)
    let card = await focusCanvasMedia(publication, mark)
    await mark('play', kind, index)
    const element = card.locator(kind === 'video' ? 'video' : 'audio')
    const metadata = await element.evaluate(node => ({ duration: node.duration, readyState: node.readyState, srcProtocol: new URL(node.src).protocol, width: node.videoWidth || null, height: node.videoHeight || null, error: node.error?.message ?? null }))
    if (metadata.readyState < 1 || metadata.duration <= 0 || metadata.srcProtocol !== 'aether-media:' || metadata.error) throw new Error(`Canvas ${kind} metadata failed: ${JSON.stringify(metadata)}`)
    const playButton = card.getByRole('button', { name: `播放${kind === 'video' ? '视频' : '音频'}：`, exact: false })
    const playRect = await playButton.boundingBox()
    if (!playRect) throw new Error(`Canvas ${kind} play control has no hit box`)
    const cardRect = await card.boundingBox()
    if (!cardRect) throw new Error(`Canvas ${kind} card has no hit box`)
    // A real pointer crosses the card before reaching its hover-only controls.
    // Jumping directly to the button does not consistently trigger :hover in Chromium.
    await page.mouse.move(cardRect.x + cardRect.width / 2, cardRect.y + Math.max(4, cardRect.height / 4), { steps: 8 })
    await page.mouse.move(playRect.x + playRect.width / 2, playRect.y + playRect.height / 2, { steps: 5 })
    await playButton.click()
    const before = await element.evaluate(node => node.currentTime)
    await element.waitFor({ state: 'attached', timeout: 15000 }).then(() => element.evaluate(async (node, start) => {
      if (!node.paused && node.currentTime > start + 0.1) return
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000
        const timer = setInterval(() => {
          if (!node.paused && node.currentTime > start + 0.1) { clearInterval(timer); resolve() }
          else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('Playback time did not advance')) }
        }, 50)
      })
    }, before)).catch(async error => {
      report.mediaPlaybackDiagnostic = await card.evaluate(card => ({
        label: card.getAttribute('aria-label'),
        media: [...card.querySelectorAll('video,audio')].map(node => ({
          currentTime: node.currentTime, duration: node.duration, paused: node.paused,
          seeking: node.seeking, readyState: node.readyState, networkState: node.networkState,
          src: node.getAttribute('src'), error: node.error ? { code: node.error.code, message: node.error.message } : null,
          buffered: Array.from({ length: node.buffered.length }, (_, index) => [node.buffered.start(index), node.buffered.end(index)])
        })),
        buttons: [...card.querySelectorAll('button')].map(button => ({ label: button.getAttribute('aria-label'), disabled: button.disabled })),
        toasts: [...document.querySelectorAll('[role="status"],[role="alert"]')].map(node => node.textContent)
      }))
      report.mediaPositionBeforePlayback = await mediaPositionDiagnostic(card)
      save()
      throw new Error(`Canvas ${kind} playback did not advance: ${JSON.stringify(report.mediaPlaybackDiagnostic)}`, { cause: error })
    })
    let decodedFrames
    if (kind === 'video') {
      // Compare frames while playing, then pause before the seek/release phase.
      const frame = () => element.evaluate(node => {
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.min(64, node.videoWidth))
        canvas.height = Math.max(1, Math.min(64, node.videoHeight))
        const context = canvas.getContext('2d', { willReadFrequently: true })
        if (!context || !node.videoWidth || node.readyState < 2) return null
        context.drawImage(node, 0, 0, canvas.width, canvas.height)
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
        let checksum = 2166136261
        for (let index = 0; index < pixels.length; index += 4) checksum = Math.imul(checksum ^ pixels[index] ^ (pixels[index + 1] << 8) ^ (pixels[index + 2] << 16) ^ (pixels[index + 3] << 24), 16777619) >>> 0
        return { checksum, width: node.videoWidth, height: node.videoHeight, readyState: node.readyState }
      })
      const first = await frame()
      await page.waitForTimeout(300)
      const second = await frame()
      decodedFrames = { first, second }
      if (!first || !second || first.checksum === second.checksum) throw new Error(`Canvas video did not expose changing decoded frames: ${JSON.stringify({ first, second })}`)
    }
    const pause = card.getByRole('button', { name: `暂停${kind === 'video' ? '视频' : '音频'}：`, exact: false })
    if (await pause.count()) {
      // Selection must keep playback controls reachable after the pointer leaves.
      // A direct button-to-button click hides the lost-hover failure this covers.
      await page.mouse.move(8, 8, { steps: 5 })
      await pause.click().catch(async error => {
        report.mediaPauseHitTest = await pause.evaluate(button => {
          const rect = button.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
          const state = element => element ? { tag: element.tagName, className: element.className, rect: element.getBoundingClientRect().toJSON(), pointerEvents: getComputedStyle(element).pointerEvents, opacity: getComputedStyle(element).opacity, zIndex: getComputedStyle(element).zIndex } : null
          return { point: { x, y }, button: state(button), hud: state(button.closest('.session-canvas__video-hud')), surface: state(button.closest('.session-canvas__video-surface')), card: state(button.closest('[data-canvas-node]')), hit: document.elementsFromPoint(x, y).slice(0, 12).map(state), hovered: [...document.querySelectorAll(':hover')].slice(-10).map(state) }
        }).catch(() => null)
        save()
        throw error
      })
    }
    await element.evaluate(async node => {
      if (node.paused) return
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000
        const timer = setInterval(() => {
          if (node.paused) { clearInterval(timer); resolve() }
          else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('Media did not pause')) }
        }, 50)
      })
    })
    const slider = card.getByRole('slider', { name: `调整${kind === 'video' ? '视频' : '音频'}进度：`, exact: false })
    await mark('seek', kind, index)
    const seekTarget = metadata.duration * 0.55
    const rect = await slider.boundingBox()
    if (!rect) throw new Error(`Canvas ${kind} scrubber is not visible`)
    const streamCountBeforeSeek = report.mediaStreams?.length ?? 0
    await page.mouse.click(rect.x + rect.width * 0.55, rect.y + rect.height / 2)
    await element.evaluate(async (node, target) => {
      if (!node.seeking && Math.abs(node.currentTime - target) < 0.2) return
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000
        const timer = setInterval(() => {
          if (!node.seeking && Math.abs(node.currentTime - target) < 0.2) { clearInterval(timer); resolve() }
          else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('Media seek did not settle')) }
        }, 50)
      })
    }, seekTarget)
    const sought = await element.evaluate(node => node.currentTime)
    save()
    if (metadata.duration < 5) throw new Error(`Canvas ${kind} requires a fixture longer than 5 seconds for deterministic seek/release validation`)
    const seekRangeResponse = report.mediaStreams?.slice(streamCountBeforeSeek).find(item => item.range && item.status === 206) ?? null
    // A seek can be served from decoded/buffered media. Range support is verified
    // from the real stream requests; do not manufacture network traffic for a buffered seek.
    await element.evaluate(node => { window.__mediaScaleDetached = node })
    await mark('release', kind, index)
    const viewportElement = page.getByTestId('ai-canvas-viewport')
    const viewport = await viewportElement.boundingBox()
    if (!viewport) throw new Error('Canvas viewport unavailable during release')
    await page.keyboard.press('Escape')
    const inspectorClose = page.locator('.session-canvas__prompt-inspector').getByRole('button', { name: '关闭详情', exact: true })
    if (await inspectorClose.count()) await inspectorClose.click()
    await viewportElement.focus()
    const beforePan = await page.locator('.session-canvas__world').getAttribute('style')
    await mark('release-pan-start', kind, index)
    await page.keyboard.down('Shift')
    for (let step = 0; step < 20; step++) await page.keyboard.press('ArrowRight')
    for (let step = 0; step < 20; step++) await page.keyboard.press('ArrowDown')
    await page.keyboard.up('Shift')
    await mark('release-pan-ended', kind, index)
    await page.waitForFunction(before => document.querySelector('.session-canvas__world')?.getAttribute('style') !== before, beforePan, { timeout: 5000 })
    const afterPan = await page.locator('.session-canvas__world').getAttribute('style')
    console.log(JSON.stringify({ mediaReleasePan: { beforePan, afterPan } }))
    await mark('release-wait-start', kind, index)
    await page.waitForFunction(() => {
      const detached = window.__mediaScaleDetached
      return detached && !detached.isConnected && detached.paused && !detached.getAttribute('src')
    }, undefined, { timeout: 15000 }).catch(async error => {
      report.releaseDiagnostic = await page.evaluate(() => {
        const detached = window.__mediaScaleDetached
        const card = detached?.closest('[data-canvas-node]')
        return {
          detached: detached ? { connected: detached.isConnected, paused: detached.paused, src: detached.getAttribute('src'), currentTime: detached.currentTime, seeking: detached.seeking, readyState: detached.readyState, error: detached.error?.message } : null,
          card: card ? { rect: card.getBoundingClientRect().toJSON(), lod: card.getAttribute('data-canvas-lod'), nodeId: card.getAttribute('data-node-id') } : null,
          viewport: document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect().toJSON(),
          world: document.querySelector('.session-canvas__world')?.getAttribute('style'),
          media: [...document.querySelectorAll('video,audio')].map(node => ({ kind: node.tagName, src: node.getAttribute('src'), paused: node.paused, currentTime: node.currentTime }))
        }
      })
      save()
      throw new Error(`Canvas ${kind} release failed: ${JSON.stringify(report.releaseDiagnostic)}`, { cause: error })
    })
    const released = await page.evaluate(() => { const node = window.__mediaScaleDetached; const result = { paused: node.paused, connected: node.isConnected, src: node.getAttribute('src') }; window.__mediaScaleDetached = undefined; return result })
    await mark('restore', kind, index)
    card = await focusCanvasMedia(publication, (step, mediaKind, mediaIndex) => mark(`restore-${step}`, mediaKind, mediaIndex))
    await mark('restore-ready', kind, index)
    const restoredElement = card.locator(kind)
    await restoredElement.evaluate(async (node, target) => {
      if (!node.seeking && node.paused && Math.abs(node.currentTime - target) < 0.2) return
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000
        const timer = setInterval(() => {
          if (!node.seeking && node.paused && Math.abs(node.currentTime - target) < 0.2) { clearInterval(timer); resolve() }
          else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('Playback position did not restore')) }
        }, 50)
      })
    }, sought).catch(async error => {
      report.mediaRestoreDiagnostic = await card.evaluate(card => ({
        label: card.getAttribute('aria-label'), sought: Number(card.querySelector('video,audio')?.currentTime),
        media: [...card.querySelectorAll('video,audio')].map(node => ({ currentTime: node.currentTime, duration: node.duration, paused: node.paused, seeking: node.seeking, readyState: node.readyState, src: node.getAttribute('src') }))
      }))
      save()
      throw new Error(`Canvas ${kind} playback restore failed: ${JSON.stringify(report.mediaRestoreDiagnostic)}`, { cause: error })
    })
    const restored = await card.locator(kind).evaluate(node => ({ currentTime: node.currentTime, paused: node.paused, readyState: node.readyState, src: Boolean(node.getAttribute('src')) }))
    checks.push({ kind, sha256, metadata, playedFrom: before, sought, released, restored, decodedFrames, seekRangeResponse })
    if (Math.abs(restored.currentTime - sought) > 0.2) throw new Error(`Canvas ${kind} did not restore its playback position: ${JSON.stringify(checks.at(-1))}`)
  }
  const media = { checks, sampledPublications: publications.length, totalPublications: report.generatedMedia.length, rangeResponses: (report.mediaStreams ?? []).slice(mediaStreamStart) }
  await finishRenderTrace(trace)
  await finishCpuProfile(profile)
  await finishPhase(`${cache}-${sample}-canvas-media-playback-seek-release`, start, media)
  report.canvasMediaPlayback = media
  save()
  if (!media.rangeResponses.some(item => item.range && item.status === 206)) throw new Error('No real Range 206 response was observed for canvas media')
}
async function measureCanvasBridgeWrite(cache, sample) {
  await startSampling()
  const started = performance.now()
  const profile = await startCpuProfile(`${cache}-${sample}-canvas-direct-bridge-write`)
  const timing = await page.evaluate(async ({ source, sessionId }) => {
    const key = 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])
    const board = window.aether.canvasBoard
    const read = await board.read(key, localStorage.getItem(key))
    if (read.error || !read.serialized) throw new Error(read.error || 'No persisted board for bridge timing')
    const snapshot = JSON.parse(read.serialized)
    const at = performance.now()
    const serialized = JSON.stringify(snapshot)
    const stringifyMs = performance.now() - at
    const cloneAt = performance.now()
    structuredClone(snapshot)
    const structuredCloneMs = performance.now() - cloneAt
    const callAt = performance.now()
    const pending = board.write(key, snapshot)
    const synchronousMs = performance.now() - callAt
    await pending
    return { nodeCount: snapshot.nodes.length, serializedBytes: serialized.length, stringifyMs, structuredCloneMs, synchronousMs, settledMs: performance.now() - callAt }
  }, { source: 'remote:' + origin, sessionId })
  await finishCpuProfile(profile)
  await finishPhase(`${cache}-${sample}-canvas-direct-bridge-write`, started, {
    ...timing,
    note: 'Diagnostic write of the unchanged persisted snapshot. It is not included in drag or normal-save timing.'
  })
}
async function storedBoard() {
  return page.evaluate(async ({ source, sessionId }) => {
    const key = 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])
    const result = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
    if (result.error) throw new Error(result.error)
    return { key, board: JSON.parse(result.serialized) }
  }, { source: 'remote:' + origin, sessionId })
}
async function canvasMountedOffscreen() {
  return page.evaluate(() => {
    const viewport = document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect()
    if (!viewport) throw new Error('Canvas viewport unavailable during windowing validation')
    const overscan = 300
    return [...document.querySelectorAll('[data-canvas-node]')].filter(card => {
      const rect = card.getBoundingClientRect()
      return rect.right <= viewport.left - overscan || rect.left >= viewport.right + overscan ||
        rect.bottom <= viewport.top - overscan || rect.top >= viewport.bottom + overscan
    }).map(card => ({ id: card.getAttribute('data-node-id'), focused: card.contains(document.activeElement) }))
  })
}
async function measureCanvasInteractions(cache, sample) {
  await showWorkspace('AI 画布')
  const viewportElement = page.getByTestId('ai-canvas-viewport')
  if (args.has('canvas-all-visible')) {
    await page.getByRole('separator', { name: '调整对话与工作区宽度', exact: true }).focus()
    for (let index = 0; index < 15; index++) await page.keyboard.press('ArrowLeft')
  }
  await viewportElement.focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Escape')
  await page.locator('.session-canvas__prompt:not([hidden])').waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '适应全部', exact: true }).click()
  await viewportElement.focus()
  const before = await storedBoard()
  const count = before.board.nodes.length
  if (args.has('canvas-all-visible')) {
    await page.waitForFunction(expected => document.querySelectorAll('[data-canvas-node]').length === expected, count, { timeout: 30000 })
  } else {
    await page.locator('[data-canvas-node="image"]').first().waitFor({ timeout: 30000 })
  }
  if (args.has('canvas-no-world-promotion')) {
    await page.addStyleTag({ content: '.session-canvas__viewport.is-camera-moving .session-canvas__world { will-change: auto; }' })
    report.notes.push('--canvas-no-world-promotion removes only the transient world-layer compositing hint after the identical fixture is fully mounted. This CSS-only diagnostic variant is not a clean performance baseline.')
  }
  if (args.has('canvas-inherited-drag-cursor')) {
    await page.addStyleTag({ content: `
      .session-canvas__viewport.is-dragging .session-canvas__world,
      .session-canvas__viewport.is-dragging .session-canvas__node,
      .session-canvas__viewport.is-dragging .session-canvas__node *,
      .session-canvas__viewport.is-dragging .session-canvas__links,
      .session-canvas__viewport.is-dragging .session-canvas__links *,
      .session-canvas__viewport.is-select-mode.is-dragging .session-canvas__world,
      .session-canvas__viewport.is-select-mode.is-dragging .session-canvas__node,
      .session-canvas__viewport.is-select-mode.is-dragging .session-canvas__node * { cursor: inherit; }
    ` })
    report.notes.push('--canvas-inherited-drag-cursor replaces only the universal drag cursor with inherited grabbing/crosshair on the existing canvas branches in this frozen app. All cards, selection, links, moveMany, persistence and overview restoration remain enabled. This diagnostic A/B is not a clean performance baseline.')
  }
  const fittedCamera = await page.locator('.session-canvas__world').evaluate(world => {
    const matrix = new DOMMatrix(getComputedStyle(world).transform)
    return { x: matrix.e, y: matrix.f, zoom: matrix.a }
  })
  const viewport = await viewportElement.boundingBox()
  if (args.has('canvas-all-visible')) {
    const mounted = await page.locator('[data-canvas-node]').count()
    if (mounted !== count) throw new Error(`All-visible canvas precondition failed: ${JSON.stringify({ mounted, count, viewport, fittedCamera })}`)
    report.notes.push('--canvas-all-visible seeds the isolated profile from the supplied real persisted canvas snapshot before each launch, fixes the workspace ratio through the accessible divider, and requires all 2000 cards after Fit all. This is a diagnostic A/B fixture, not a clean performance baseline; production source and normal user persistence behavior are unchanged.')
  }
  await page.keyboard.press('Control+a')
  await page.waitForFunction(expected => document.querySelector('[data-testid="canvas-selection-count"]')?.textContent === `已选 ${expected} 项`, count)
  const mountedAfterSelect = await page.locator('[data-canvas-node]').count()
  const offscreenAfterSelect = await canvasMountedOffscreen()
  if (!mountedAfterSelect || offscreenAfterSelect.length) throw new Error(`Multi-selection mounted offscreen canvas cards: ${JSON.stringify({ mountedAfterSelect, count, offscreenAfterSelect })}`)
  const hit = await page.evaluate(() => {
    const viewport = document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect()
    if (!viewport) return null
    let best = null
    for (let row = 1; row <= 16; row++) for (let column = 1; column <= 20; column++) {
      const x = viewport.left + viewport.width * column / 21
      const y = viewport.top + viewport.height * row / 17
      const target = document.elementFromPoint(x, y)
      const card = target?.closest('[data-canvas-node="image"]')
      if (!card || target.closest('button,textarea,input,select,a[href],[contenteditable="true"],[data-canvas-interactive]')) continue
      const rect = card.getBoundingClientRect()
      const area = (Math.min(rect.right, viewport.right) - Math.max(rect.left, viewport.left)) *
        (Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top))
      if (area > 0 && (!best || area > best.area)) best = { id: card.getAttribute('data-node-id'), x, y, area }
    }
    return best
  })
  if (!hit) throw new Error('No actual image hit point is available for the multi-drag')
  const dx = 40, dy = 24
  if (args.has('drag-lod0-overview')) await page.evaluate(setupCanvasOverview, before)
  await page.mouse.move(hit.x, hit.y)
  await page.mouse.down()
  await startSampling()
  const dragStarted = performance.now()
  const dragProfile = await startCpuProfile(`${cache}-${sample}-canvas-drag`)
  const dragTrace = args.has('render-trace') ? await startRenderTrace(`${cache}-${sample}-canvas-multi-drag`) : null
  await page.mouse.move(hit.x + dx, hit.y + dy, { steps: 16 })
  await page.locator('.session-canvas__viewport.is-dragging').waitFor({ timeout: 3000 })
  const mountedDuringDrag = await page.locator('[data-canvas-node]').count()
  // Culling validation reads every card rectangle; do not charge that forced
  // renderer layout to the product's drag frame budget.
  await page.evaluate(() => window.__mediaScale.pause())
  const offscreenDuringDrag = await canvasMountedOffscreen()
  await page.evaluate(() => window.__mediaScale.resume())
  if (!mountedDuringDrag || offscreenDuringDrag.length) throw new Error(`Multi-drag mounted offscreen canvas cards: ${JSON.stringify({ mountedDuringDrag, count, offscreenDuringDrag })}`)
  const dragSavedAfter = Date.now()
  const durableWrite = args.has('bridge-timing') && !args.has('skip-drag-save') ? waitForCanvasWrite(
    dragSavedAfter,
    Math.floor(JSON.stringify(before.board).length * 0.95)
  ) : null
  if (args.has('canvas-track-layout-reads')) await page.evaluate(() => {
    const state = { reads: [], original: Element.prototype.getClientRects }
    window.__mediaScaleCanvasLayoutReads = state
    Element.prototype.getClientRects = function (...parameters) {
      const rects = state.original.apply(this, parameters)
      state.reads.push({ at: performance.now(), count: rects.length, stack: new Error().stack })
      return rects
    }
  })
  await page.mouse.up()
  const dragLayoutReads = args.has('canvas-track-layout-reads') ? await page.evaluate(() => {
    const state = window.__mediaScaleCanvasLayoutReads
    Element.prototype.getClientRects = state.original
    delete window.__mediaScaleCanvasLayoutReads
    return state.reads
  }) : undefined
  const overview = args.has('drag-lod0-overview') ? await page.evaluate(expected => {
    const state = window.__mediaScaleCanvasOverviewState
    return {
      paintedNodes: state?.maxPaintedNodes ?? 0,
      realCardsRetained: document.querySelectorAll('[data-canvas-node]').length,
      canvasHiddenAfterSettlement: state?.canvas.hidden,
      worldVisibilityAfterSettlement: state?.world.style.visibility || 'visible',
      expectedNodes: expected
    }
  }, count) : null
  if (overview && (overview.paintedNodes !== count || overview.realCardsRetained !== count || !overview.canvasHiddenAfterSettlement || overview.worldVisibilityAfterSettlement !== 'visible')) {
    throw new Error(`Canvas LOD0 overview did not preserve and restore the full drag: ${JSON.stringify(overview)}`)
  }
  await finishRenderTrace(dragTrace)
  await finishCpuProfile(dragProfile)
  await finishPhase(`${cache}-${sample}-canvas-multi-drag`, dragStarted, {
    draggedNodes: count, mountedAfterSelect, mountedDuringDrag,
    note: 'Pointer interaction only. Persistence is measured separately below.',
    ...(dragLayoutReads ? { layoutReadsAfterPointerUp: dragLayoutReads } : {}),
    ...(overview ? { overview } : {})
  })
  await page.locator('.session-canvas__world').waitFor({ state: 'visible' })
  const persistenceBoundary = args.has('persistence-boundary-detail') ? [] : null
  const persistenceMark = async name => {
    persistenceBoundary?.push({ name, wallTime: Date.now() })
    if (persistenceBoundary) await markSampling(name)
  }
  const persistenceProfile = await startCpuProfile(`${cache}-${sample}-canvas-drag-persistence`)
  const persistenceTrace = await startRenderTrace(`${cache}-${sample}-canvas-drag-persistence`)
  // Trace/CDP attachment is outside the sampled window. An outlier immediately
  // after this point belongs to the renderer wait/read, not trace startup.
  await startSampling()
  const persistenceStarted = performance.now()
  await persistenceMark('persistence-sampling-started')
  await page.locator('.session-canvas__world').waitFor({ state: 'visible' })
  await persistenceMark('persistence-world-visible')
  const zoom = await page.locator('.session-canvas__world').evaluate(world => new DOMMatrix(getComputedStyle(world).transform).a)
  await persistenceMark('persistence-zoom-read')
  const key = before.key
  // Reading an IPC snapshot serializes it in the isolated world. Do that only
  // after stopping rAF sampling, otherwise verification can manufacture a gap.
  const durable = durableWrite ? await durableWrite : null
  await persistenceMark('persistence-durable')
  if (args.has('skip-drag-save') || !args.has('bridge-timing')) await page.waitForTimeout(650)
  await persistenceMark('persistence-observation-ended')
  await finishCpuProfile(persistenceProfile)
  await finishRenderTrace(persistenceTrace)
  await finishPhase(`${cache}-${sample}-canvas-drag-persistence`, persistenceStarted, {
    draggedNodes: count, mountedAfterSelect, mountedDuringDrag,
    persistedDelta: { x: dx / zoom, y: dy / zoom },
    ...(durable ? { durableWrite: durable } : {}),
    persistenceVerifiedOutsideSampling: true,
    note: durableWrite
      ? 'Sampling ends before full snapshot readback. The instrumented main-process durable event confirms a complete snapshot write; all positions are then verified outside sampling.'
      : args.has('skip-drag-save')
        ? 'Fixed 650ms observation window, not a save-duration measurement. Full snapshot readback happens outside sampling; the control deliberately retains previous on-disk positions.'
        : 'Fixed 650ms observation window without bridge injection or polling, not a save-duration measurement. All persisted positions are verified after sampling ends.'
  })
  const after = await storedBoard()
  if (args.has('skip-drag-save')) {
    const unchanged = before.board.nodes.every((node, index) => {
      const next = after.board.nodes[index]
      return next?.id === node.id && next.x === node.x && next.y === node.y
    })
    if (!unchanged) throw new Error('The no-save control unexpectedly changed persisted positions')
    const phase = report.phases.find(phase => phase.name === `${cache}-${sample}-canvas-drag-persistence`)
    phase.details.previousDiskPositionsVerifiedUnchangedOutsideSampling = true
    report.notes.push('The no-save control deliberately retains the previous on-disk positions; its drag commit is not a persistence success.')
  } else {
    const nodes = new Map(after.board.nodes.map(node => [node.id, node]))
    const valid = before.board.nodes.every(node => {
      const next = nodes.get(node.id)
      return next && Math.abs(next.x - node.x - dx / zoom) < 0.5 && Math.abs(next.y - node.y - dy / zoom) < 0.5
    })
    if (!valid) {
      const original = new Map(before.board.nodes.map(node => [node.id, node]))
      report.dragDiagnostic = {
        expectedDelta: { x: dx / zoom, y: dy / zoom }, zoom,
        positions: after.board.nodes.map(node => ({ id: node.id, before: { x: original.get(node.id).x, y: original.get(node.id).y }, after: { x: node.x, y: node.y } })),
        dom: await page.evaluate(() => ({
          selection: document.querySelector('[data-testid="canvas-selection-count"]')?.textContent,
          world: document.querySelector('.session-canvas__world')?.getAttribute('style'),
          saveError: document.querySelector('.session-canvas__save-error')?.textContent,
          cards: [...document.querySelectorAll('[data-canvas-node="image"]')].map(node => ({ id: node.getAttribute('data-node-id'), style: node.getAttribute('style'), selected: node.getAttribute('aria-selected') }))
        }))
      }
      save()
      throw new Error(`Canvas drag persistence mismatch: ${JSON.stringify(report.dragDiagnostic)}`)
    }
    const phase = report.phases.find(phase => phase.name === `${cache}-${sample}-canvas-drag-persistence`)
    phase.details.allPersistedPositionsVerifiedOutsideSampling = true
  }
  save()
  if (args.has('bridge-timing')) await measureCanvasBridgeWrite(cache, sample)
  await page.keyboard.press('Escape')
  await viewportElement.focus()
  const bounds = await viewportElement.boundingBox()
  if (!bounds) throw new Error('Canvas viewport unavailable during continuous pan/zoom')
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  await startSampling()
  const panStarted = performance.now()
  const profile = await startCpuProfile(`${cache}-${sample}-canvas-pan-zoom`)
  const panTrace = await startRenderTrace(`${cache}-${sample}-canvas-pan-zoom`)
  const transforms = []
  for (let index = 0; index < 24; index++) {
    await page.keyboard.down('Shift')
    await page.mouse.wheel(index % 2 ? 80 : -80, 120)
    await page.keyboard.up('Shift')
    await page.mouse.wheel(0, index % 4 < 2 ? -35 : 35)
    await page.waitForTimeout(50)
    transforms.push(await page.locator('.session-canvas__world').getAttribute('style'))
  }
  await page.waitForTimeout(0)
  const result = { mountedAfterSelect, mountedDuringDrag, panZoomInputSteps: 48, distinctCameraTransforms: new Set(transforms).size }
  if (new Set(transforms).size < 2) throw new Error('Real pan/zoom input did not change the canvas camera')
  if (!args.has('cpu-profile') && !args.has('render-trace')) {
    await finishPhase(`${cache}-${sample}-canvas-pan-zoom-input`, panStarted, result)
  }
  await startSampling()
  const settledStarted = performance.now()
  const settledProfile = args.has('cpu-profile') || args.has('render-trace') ? null : await startCpuProfile(`${cache}-${sample}-canvas-pan-zoom-settled`)
  await page.waitForTimeout(700)
  await finishCpuProfile(settledProfile)
  await finishCpuProfile(profile)
  await finishRenderTrace(panTrace)
  await finishPhase(`${cache}-${sample}-canvas-pan-zoom-settled`, settledStarted, { ...result, note: 'The 700ms idle window starts after all real wheel inputs and includes the 140ms delayed camera commit and 180ms movement-state cleanup. Trace/profile instrumentation is diagnostic, not a clean baseline.' })
}
async function showConversation(mark = async () => {}) {
  await mark('conversation-view-menu-start')
  await page.locator('.menu-bar__menus').getByRole('button', { name: '查看', exact: true }).click()
  await mark('conversation-view-menu-opened')
  const workspace = page.getByRole('menu', { name: '查看', exact: true }).getByRole('menuitem', { name: '工作区', exact: true })
  await workspace.focus()
  await workspace.press('ArrowRight')
  await mark('conversation-workspace-menu-opened')
  await page.getByRole('menu', { name: '工作区', exact: true }).getByRole('menuitem', { name: '协作对话', exact: true }).click()
  await mark('conversation-menu-clicked')
}
async function measureConversationInteractions(cache, sample) {
  const started = performance.now()
  await markSampling('conversation-open-start')
  await showConversation()
  const windowElement = page.locator('.conversation-turn-window')
  await windowElement.waitFor({ timeout: 60000 })
  await markSampling('conversation-window-ready')
  if (await windowElement.getAttribute('data-virtualized') !== 'true') {
    await finishPhase(`${cache}-${sample}-conversation-navigation`, started, { virtualized: false, reason: 'This small sample has no more than 50 turns; not a large-history acceptance result.' })
    return
  }
  const scroll = page.locator('.work-conversation__scroll'), rect = await scroll.boundingBox()
  if (!rect) throw new Error('Conversation scroll viewport unavailable')
  await markSampling('conversation-open')
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  const ranges = []
  for (let index = 0; index < 16; index++) {
    await markSampling(`wheel-${index}`)
    await page.mouse.wheel(0, 1800)
    await markSampling(`wheel-${index}-settle`)
    await page.waitForTimeout(50)
    await markSampling(`wheel-${index}-range-read`)
    ranges.push(await windowElement.evaluate(node => ({ start: Number(node.dataset.windowStart), end: Number(node.dataset.windowEnd), mounted: node.querySelectorAll('[data-window-turn]').length })))
  }
  await markSampling('top-click')
  await page.getByRole('button', { name: '回到顶部', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.conversation-turn-window')?.dataset.windowStart === '0')
  await markSampling('top-condition-met')
  const firstTurn = await windowElement.locator('[data-window-turn]').first().getAttribute('data-window-turn')
  await markSampling('canvas-tab-click')
  await showWorkspace('AI 画布')
  await markSampling('view-menu-open')
  await page.locator('.menu-bar__menus').getByRole('button', { name: '查看', exact: true }).click()
  await markSampling('workspace-menu-hover')
  await page.getByRole('menu', { name: '查看', exact: true }).getByRole('menuitem', { name: '工作区', exact: true }).hover()
  await markSampling('conversation-menu-click')
  await page.getByRole('menu', { name: '工作区', exact: true }).getByRole('menuitem', { name: '协作对话', exact: true }).click()
  await page.waitForFunction(id => document.querySelector(`[data-window-turn="${CSS.escape(id)}"]`), firstTurn)
  await markSampling('first-turn-restored')
  await page.getByRole('button', { name: '回到底部', exact: true }).click()
  await page.waitForFunction(() => {
    const pane = document.querySelector('.work-conversation__scroll')
    return pane && pane.scrollHeight - pane.clientHeight - pane.scrollTop < 4
  })
  await markSampling('bottom-condition-met')
  const mounted = await windowElement.locator('[data-window-turn]').count()
  await markSampling('final-mounted-read')
  if (mounted > 26 || ranges.some(item => item.mounted > 26)) throw new Error(`Conversation window exceeded its bounded mount range: ${JSON.stringify(ranges)}`)
  await finishPhase(`${cache}-${sample}-conversation-scroll-navigation`, started, { virtualized: true, realWheelSteps: ranges.length, ranges, mounted, restoredFirstTurn: firstTurn })
}
async function measureMediaPlayerInteractions(cache, sample) {
  const started = performance.now()
  const profile = await startCpuProfile(`${cache}-${sample}-archived-media-playback`)
  const trace = args.has('archived-media-trace') ? await startRenderTrace(`${cache}-${sample}-archived-media-playback`) : null
  const toggle = page.getByTestId('toggle-canvas-workflow')
  const workflow = page.getByTestId('canvas-media-workflow')
  await page.waitForFunction(() => document.querySelector('[data-testid="canvas-media-workflow"]:not([hidden]) .media-asset-player[data-media-player-zone="visible"] audio[src], [data-testid="canvas-media-workflow"]:not([hidden]) .media-asset-player[data-media-player-zone="visible"] video[src]'))
  const player = workflow.locator('.media-asset-player[data-media-player-zone="visible"]').filter({ has: page.locator('audio[src], video[src]') }).first()
  const id = await player.getAttribute('data-media-asset-id')
  if (!id) throw new Error('Visible archived media player has no asset identity')
  const element = player.locator('audio, video')
  await element.evaluate(node => { node.currentTime = Math.min(2, Math.max(0, node.duration / 4)); return node.play() })
  await page.waitForFunction(id => {
    const node = document.querySelector(`[data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] audio, [data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] video`)
    return node && !node.paused && node.currentTime > 2
  }, id)
  const saved = await element.evaluate((node, lightweight) => {
    window.__mediaScalePositionTrace = []
    const record = (target, action, value) => window.__mediaScalePositionTrace.push({ action, value, target: target === node ? 'archived' : 'current', time: target.currentTime, connected: target.isConnected, src: target.getAttribute('src'), ...(action === 'seek' && !lightweight ? { stack: new Error().stack } : {}) })
    const descriptors = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
    if (!lightweight) {
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true, enumerable: descriptors.enumerable, get: descriptors.get, set(value) { record(this, 'seek', value); descriptors.set.call(this, value) } })
      for (const type of ['pause', 'loadedmetadata', 'canplay', 'seeked', 'emptied', 'timeupdate']) node.addEventListener(type, event => record(event.currentTarget, type), { capture: true })
      const mapSet = Map.prototype.set, mapGet = Map.prototype.get
      Map.prototype.set = function(key, value) {
        if (typeof key === 'string' && key.startsWith('ma_') && typeof value === 'number') window.__mediaScalePositionTrace.push({ action: 'map-set', key, value, stack: new Error().stack })
        return mapSet.call(this, key, value)
      }
      Map.prototype.get = function(key) {
        const value = mapGet.call(this, key)
        if (typeof key === 'string' && key.startsWith('ma_') && typeof value === 'number') window.__mediaScalePositionTrace.push({ action: 'map-get', key, value, stack: new Error().stack })
        return value
      }
    }
    window.__mediaScalePositionObserver = new MutationObserver(() => {
      for (const media of document.querySelectorAll('audio,video')) if (!media.__mediaScaleObserved) {
        media.__mediaScaleObserved = true
        record(media, 'attach')
        if (!lightweight) for (const type of ['pause', 'loadedmetadata', 'canplay', 'seeked', 'emptied', 'timeupdate']) media.addEventListener(type, event => record(event.currentTarget, type), { capture: true })
      }
    })
    window.__mediaScalePositionObserver.observe(document.body, { childList: true, subtree: true })
    window.__mediaScaleArchived = node
    node.pause()
    return node.currentTime
  }, args.has('light-media-diagnostics'))
  await markSampling('playback-ready')
  report.archivedMediaPositionBeforeClose = args.has('light-media-diagnostics') ? { assetId: id, positions: null, skippedIntrusiveFiberRead: true } : await player.evaluate(card => {
    const key = Object.keys(card).find(key => key.startsWith('__reactFiber$'))
    let fiber = key ? card[key] : null, positions
    while (fiber) {
      if (fiber.memoizedProps?.positions instanceof Map) { positions = [...fiber.memoizedProps.positions]; break }
      fiber = fiber.return
    }
    return { assetId: card.getAttribute('data-media-asset-id'), positions }
  })
  save()
  await markSampling('paused')
  await toggle.click()
  await page.waitForFunction(() => {
    const node = window.__mediaScaleArchived
    return node && !node.isConnected && node.paused && !node.getAttribute('src')
  }, undefined, { timeout: 15000 }).catch(async error => {
    report.archivedMediaDiagnostic = await page.evaluate(() => ({
      workflow: { present: Boolean(document.querySelector('[data-testid="canvas-media-workflow"]')), hidden: document.querySelector('[data-testid="canvas-media-workflow"]')?.hidden },
      toggle: document.querySelector('[data-testid="toggle-canvas-workflow"]')?.getAttribute('aria-pressed'),
      archived: window.__mediaScaleArchived ? { connected: window.__mediaScaleArchived.isConnected, paused: window.__mediaScaleArchived.paused, src: window.__mediaScaleArchived.getAttribute('src') } : null,
      players: [...document.querySelectorAll('.media-asset-player')].map(player => ({ id: player.getAttribute('data-media-asset-id'), phase: player.getAttribute('data-media-player-phase'), zone: player.getAttribute('data-media-player-zone'), hidden: player.closest('[hidden]')?.className, media: [...player.querySelectorAll('audio,video')].map(node => ({ src: node.getAttribute('src'), paused: node.paused })) }))
    }))
    save()
    throw new Error(`Archived media release failed: ${JSON.stringify(report.archivedMediaDiagnostic)}`, { cause: error })
  })
  const released = await page.evaluate(() => {
    const node = window.__mediaScaleArchived
    return { connected: node.isConnected, paused: node.paused, src: node.getAttribute('src') }
  })
  await markSampling('release-condition-met')
  await toggle.click()
  const returned = workflow.locator(`[data-media-asset-id="${id}"] audio, [data-media-asset-id="${id}"] video`)
  await returned.waitFor({ timeout: 30000 })
  await markSampling('media-attached')
  const repeatedRestores = []
  const positionSnapshots = []
  let expectedPosition = saved
  const readPositionMap = () => args.has('light-media-diagnostics') ? Promise.resolve(undefined) : returned.evaluate(card => {
    const key = Object.keys(card).find(key => key.startsWith('__reactFiber$'))
    let fiber = key ? card[key] : null
    while (fiber) {
      if (fiber.memoizedProps?.positions instanceof Map) return [...fiber.memoizedProps.positions]
      fiber = fiber.return
    }
  })
  for (let cycle = 0; cycle < 8; cycle++) {
    await markSampling(`restore-${cycle}-wait`)
    if (cycle > 0) {
      await returned.evaluate(node => { window.__mediaScaleArchived = node; node.pause() })
      if (cycle === 1) {
        expectedPosition = await returned.evaluate(node => {
          node.currentTime = Math.min(3, Math.max(0, node.duration / 5))
          return node.currentTime
        })
        await page.waitForFunction(id => {
          const node = document.querySelector(`[data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] audio, [data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] video`)
          return node && !node.seeking
        }, id)
      }
      await markSampling(`restore-${cycle}-paused`)
      await page.waitForTimeout(300)
      await markSampling(`restore-${cycle}-position-read`)
      const beforeClose = await readPositionMap()
      positionSnapshots.push({ cycle, stage: 'before-close', positions: beforeClose })
      if (cycle === 1 && !args.has('light-media-diagnostics') && Math.abs((beforeClose?.find(([key]) => key === id)?.[1] ?? 0) - expectedPosition) > 0.01) {
        throw new Error(`Paused seek was not saved before close: ${JSON.stringify({ id, expectedPosition, beforeClose })}`)
      }
      await markSampling(`restore-${cycle}-close-click`)
      await toggle.click()
      await page.waitForFunction(() => {
        const node = window.__mediaScaleArchived
        return node && !node.isConnected && node.paused && !node.getAttribute('src')
      }, undefined, { timeout: 15000 })
      await markSampling(`restore-${cycle}-release-condition-met`)
      await toggle.click()
      await returned.waitFor({ timeout: 30000 })
      await markSampling(`restore-${cycle}-media-attached`)
      positionSnapshots.push({ cycle, stage: 'after-open', positions: await readPositionMap() })
    }
    await page.waitForFunction(({ id, saved }) => {
      const node = document.querySelector(`[data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] audio, [data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] video`)
      return node?.paused && Math.abs(node.currentTime - saved) < 0.3
    }, { id, saved: expectedPosition }, { timeout: 15000 }).catch(async error => {
      report.archivedMediaRestoreDiagnostic = {
        cycle,
        saved,
        players: await workflow.locator(`[data-media-asset-id="${id}"]`).evaluateAll(cards => cards.map(card => ({
          phase: card.getAttribute('data-media-player-phase'), zone: card.getAttribute('data-media-player-zone'),
          text: card.textContent,
          media: [...card.querySelectorAll('audio,video')].map(node => ({
            currentTime: node.currentTime, duration: node.duration, paused: node.paused,
            readyState: node.readyState, src: node.getAttribute('src'), error: node.error?.message ?? null
          }))
        }))),
        beforeClose: report.archivedMediaPositionBeforeClose,
        positionSnapshots,
        positionsAfterRestore: await workflow.locator(`[data-media-asset-id="${id}"]`).first().evaluate(card => {
          const key = Object.keys(card).find(key => key.startsWith('__reactFiber$'))
          let fiber = key ? card[key] : null
          while (fiber) {
            if (fiber.memoizedProps?.positions instanceof Map) return [...fiber.memoizedProps.positions]
            fiber = fiber.return
          }
        }),
        positionTrace: await page.evaluate(() => window.__mediaScalePositionTrace)
      }
      save()
      throw new Error(`Archived media playback restore failed: ${JSON.stringify(report.archivedMediaRestoreDiagnostic)}`, { cause: error })
    })
    const current = await returned.evaluate(node => ({ paused: node.paused, currentTime: node.currentTime, readyState: node.readyState }))
    repeatedRestores.push({ cycle, ...current })
    await markSampling(`restore-${cycle}-condition-met`)
    if (Math.abs(current.currentTime - expectedPosition) > 0.3) throw new Error(`Archived player lost its playback position: ${JSON.stringify({ saved: expectedPosition, released, restored: current })}`)
  }
  const restored = repeatedRestores.at(-1)

  const scroller = workflow.locator('.canvas-workflow__body')
  const players = workflow.locator('.media-asset-player[data-media-asset-kind="video"], .media-asset-player[data-media-asset-kind="audio"]')
  const count = await players.count()
  let scrollVerified = false
  if (count >= 4) {
    await returned.evaluate(node => { window.__mediaScaleArchived = node; return node.play() })
    const body = await scroller.boundingBox()
    if (!body) throw new Error('Media export scroll container is unavailable')
    await markSampling('scroll-down-dispatch')
    await page.mouse.move(body.x + body.width / 2, body.y + body.height / 2)
    await page.mouse.wheel(0, 1400)
    await page.waitForFunction(id => document.querySelector(`[data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"]`)?.dataset.mediaPlayerPhase === 'idle', id, { timeout: 15000 })
    await page.waitForFunction(() => {
      const node = window.__mediaScaleArchived
      return node && !node.isConnected && node.paused && !node.getAttribute('src')
    })
    await markSampling('scroll-down-release-condition-met')
    scrollVerified = true
    await page.mouse.wheel(0, -1400)
    await markSampling('scroll-up-dispatch-ended')
    await page.waitForFunction(({ id, saved }) => {
      const node = document.querySelector(`[data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] audio, [data-testid="canvas-media-workflow"]:not([hidden]) [data-media-asset-id="${CSS.escape(id)}"] video`)
      return node?.paused && Math.abs(node.currentTime - saved) < 0.3
    }, { id, saved: expectedPosition }, { timeout: 15000 }).catch(async error => {
      report.archivedMediaScrollRestoreDiagnostic = await page.evaluate(({ id, saved }) => ({
        saved,
        scrollers: [...document.querySelectorAll('[data-testid="canvas-media-workflow"] .canvas-workflow__body')].map(node => ({
          scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight
        })),
        players: [...document.querySelectorAll('[data-testid="canvas-media-workflow"]:not([hidden]) .media-asset-player')].map(card => ({
          id: card.getAttribute('data-media-asset-id'),
          target: card.getAttribute('data-media-asset-id') === id,
          phase: card.getAttribute('data-media-player-phase'),
          zone: card.getAttribute('data-media-player-zone'),
          bounds: (() => { const rect = card.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, height: rect.height } })(),
          text: card.textContent,
          media: [...card.querySelectorAll('audio,video')].map(node => ({
            src: node.getAttribute('src'), paused: node.paused, currentTime: node.currentTime,
            duration: node.duration, readyState: node.readyState, error: node.error?.message ?? null
          }))
        })),
        positionTrace: window.__mediaScalePositionTrace
      }), { id, saved: expectedPosition })
      save()
      throw new Error(`Archived media scroll restore failed: ${JSON.stringify(report.archivedMediaScrollRestoreDiagnostic)}`, { cause: error })
    })
    await markSampling('scroll-up-restore-condition-met')
  }
  await finishRenderTrace(trace)
  await finishCpuProfile(profile)
  await finishPhase(`${cache}-${sample}-archived-media-play-pause-release-restore`, started, { assetId: id, saved: expectedPosition, released, restored, repeatedRestores, scrollVerified, availablePlayers: count, note: 'Audio output is not subjectively listened to; playback state and advancing time are checked.' })
}
async function measure(cache, sample) {
  const launched = performance.now(); await launchApp()
  const interactive = await finishPhase(`${cache}-${sample}-open-interactive`, launched, { signal: 'engine ready, persisted real session opened', cacheNote: cache === 'cold' ? 'Fresh Electron + engine process, empty thumbnail directory; OS file cache not flushed.' : 'Fresh Electron process, existing engine thumbnail cache; OS cache not flushed.' })
  if (args.has('launch-only')) {
    await captureLaunchState('launch-only-ready')
    await page.screenshot({ path: path.join(fixture, `logs/launch-only-${sample}.png`), timeout: 10000 })
    await closeApp()
    return interactive
  }
  await startSampling(); const mediaStarted = performance.now(), uploaded = await uploadMedia()
  await finishPhase(`${cache}-${sample}-engine-media-upload`, mediaStarted, uploaded)
  if (uploaded?.skipped && !requested.generatedMedia && (requested.videos > 0 || requested.audio > 0)) throw new Error(`Media capability missing: ${uploaded.reason}`)
  if (Array.isArray(uploaded) && uploaded.some(item => item.error || item.sha256 !== manifest[item.kind === 'video' ? 'videos' : 'audio']?.find(file => file.name === item.name)?.sha256)) throw new Error('Real engine media upload or SHA validation failed')
  await showWorkspace('AI 画布'); await page.getByTestId('ai-canvas-viewport').waitFor()
  const recoveryPlan = { ...publicationCapacityPlan(requested.canvasNodes, manifest.videos.length, manifest.audio.length) }
  if (resume) {
    const key = 'aether.work.canvas.v1:' + JSON.stringify(['remote:' + origin, sessionId])
    // The initial publication plan excludes real audio/video added by its later
    // media publication. Their final persisted target is bounded by the board cap.
    const expected = Math.min(2000, requested.canvasNodes + manifest.videos.length + manifest.audio.length)
    const deadline = performance.now() + 180000
    let saved = null
    let observed = null
    // Poll outside the page: each IPC read is explicitly awaited before deciding
    // whether recovery is complete; an intermediate publication cannot advance
    // the rest of the probe or replace its target.
    while (performance.now() < deadline) {
      saved = await page.evaluate(async key => {
        const result = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
        return result.serialized ? JSON.parse(result.serialized) : null
      }, key)
      const kinds = Object.fromEntries(['image', 'video', 'audio', 'note'].map(kind => [kind, saved?.nodes.filter(node => node.kind === kind || (node.kind === 'media' && node.mediaKind === kind)).length ?? 0]))
      observed = { expected, actual: saved?.nodes.length ?? 0, kinds }
      if (saved?.nodes.length === expected && kinds.video === manifest.videos.length && kinds.audio === manifest.audio.length) break
      saved = null
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    report.recoveryObserved ??= []
    report.recoveryObserved.push(observed)
    if (!saved) throw new Error(`Timed out waiting for complete persisted canvas recovery: ${JSON.stringify(observed)}`)
    const kinds = Object.fromEntries(['image', 'video', 'audio', 'note'].map(kind => [kind, saved.nodes.filter(node => node.kind === kind || (node.kind === 'media' && node.mediaKind === kind)).length]))
    recoveryPlan.imageNodes = kinds.image
    recoveryPlan.paddingNotes = kinds.note
    recoveryPlan.mediaNodes = kinds.video + kinds.audio
    requested.canvasNodes = saved.nodes.length
  }
  // Fill the few positions left by complete media groups with real notes, so the
  // requested total includes audio/video instead of exceeding the product limit.
  for (let index = 0; index < recoveryPlan.paddingNotes; index++) {
    await page.getByRole('button', { name: '添加便签', exact: true }).click()
  }
  await startSampling(); const canvasStarted = performance.now()
  const recoveryStarted = performance.now()
  const recoveryProfile = await startCpuProfile(`${cache}-${sample}-complete-canvas-recovery`)
  await page.waitForFunction(async ({ source, sessionId, expected }) => {
    const key = 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])
    const result = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
    return result.serialized && JSON.parse(result.serialized).nodes.length === expected
  }, { source: 'remote:' + origin, sessionId, expected: requested.canvasNodes }, { timeout: 180000 })
  const fullRecoveryMs = performance.now() - recoveryStarted
  await finishCpuProfile(recoveryProfile)
  const decodeProfile = await startCpuProfile(`${cache}-${sample}-visible-image-decode`)
  const decodeTrace = await startRenderTrace(`${cache}-${sample}-visible-image-decode`)
  const stableViewStarted = performance.now()
  const imageBoundary = args.has('image-boundary-detail') ? [] : null
  const imageMark = async name => {
    imageBoundary?.push({ name, wallTime: Date.now() })
    if (imageBoundary) await markSampling(name)
  }
  await imageMark('image-navigation-start')
  const imagePublication = JSON.parse(fs.readFileSync(path.join(fixture, 'publication.json'), 'utf8')).results.at(-1)
  const imageItem = imagePublication.items.find(item => item.kind === 'image')
  await showConversation(imageMark)
  await imageMark('image-conversation-opened')
  const navigation = page.getByRole('navigation', { name: '消息导航', exact: true })
  if (await navigation.getAttribute('data-variant') === 'radar' && await navigation.getAttribute('data-state') !== 'open') {
    await navigation.getByRole('button', { name: '展开消息导航', exact: true }).hover()
    await imageMark('image-navigation-hover-ended')
    await navigation.page().locator('[aria-label="消息导航"][data-state="open"]').waitFor({ timeout: 10000 })
    await imageMark('image-navigation-opened')
  }
  await imageMark('image-turn-jump-ready')
  await navigation.getByRole('button', { name: `跳转到：${imageItem.imageFrame.prompt}`, exact: true }).click()
  await imageMark('image-turn-jump-clicked')
  const imageResult = page.locator(`[data-final-result-run="${imagePublication.runId}"]`)
  await imageResult.waitFor({ timeout: 30000 })
  await imageMark('image-result-visible')
  await imageResult.getByRole('button', { name: '在画布中查看', exact: true }).click()
  await imageMark('image-reveal-clicked')
  await showWorkspace('AI 画布')
  await imageMark('image-canvas-opened')
  const imageCard = page.locator(`[data-canvas-node="image"][aria-label="图片：${imageItem.name}"]`)
  await imageCard.waitFor({ timeout: 30000 })
  await imageMark('image-card-mounted')
  await page.waitForFunction(name => {
    const card = document.querySelector(`[data-canvas-node="image"][aria-label="图片：${name}"]`)
    return card?.classList.contains('is-selected') && card.getAttribute('data-canvas-lod') !== '0'
  }, imageItem.name, { timeout: 30000 })
  await imageMark('image-target-selected')
  await page.waitForFunction(() => {
    const viewport = document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect()
    const visible = [...document.querySelectorAll('[data-canvas-node="image"]')].filter(card => {
      const r = card.getBoundingClientRect()
      return card.getAttribute('data-canvas-lod') !== '0' && viewport && r.right > viewport.x && r.left < viewport.right && r.bottom > viewport.y && r.top < viewport.bottom
    })
    return visible.length > 0 && visible.every(card => { const image = card.querySelector('img'); return image?.complete && image.naturalWidth > 0 })
  }, undefined, { timeout: 30000 }).catch(async error => {
    report.imageDecodeDiagnostic = await page.evaluate(async ({ source, sessionId }) => {
      const key = 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])
      const result = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
      const stored = result.serialized ? JSON.parse(result.serialized) : null
      return {
        storedCamera: stored?.camera, nodeCount: stored?.nodes?.length,
        viewport: document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect().toJSON(),
        world: document.querySelector('.session-canvas__world')?.getAttribute('style'),
        zoom: document.querySelector('[aria-label="缩放比例"]')?.textContent,
        images: [...document.querySelectorAll('[data-canvas-node="image"]')].map(card => ({
          rect: card.getBoundingClientRect().toJSON(), lod: card.getAttribute('data-canvas-lod'),
          style: card.getAttribute('style'), text: card.textContent,
          image: card.querySelector('img') ? { src: card.querySelector('img').src, complete: card.querySelector('img').complete, width: card.querySelector('img').naturalWidth } : null
        })),
        errors: [...document.querySelectorAll('[role="alert"],.session-canvas__save-error')].map(node => node.textContent)
      }
    }, { source: 'remote:' + origin, sessionId })
    save()
    throw error
  })
  await imageMark('image-visible-natural-size')
  const images = await page.locator('[data-canvas-node="image"]').evaluateAll(async (cards, timing) => {
    const viewport = document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect()
    return Promise.all(cards.filter(card => {
      const r = card.getBoundingClientRect()
      return card.getAttribute('data-canvas-lod') !== '0' && viewport && r.right > viewport.x && r.left < viewport.right && r.bottom > viewport.y && r.top < viewport.bottom
    }).map(async card => {
      const image = card.querySelector('img')
      if (!image) return { missingImage: true }
      const thumbnailDecodeAt = performance.now()
      if (timing) console.log('[media-scale-thumbnail] ' + JSON.stringify({ operation: 'decode-start', wallTime: Date.now(), at: thumbnailDecodeAt, label: card.getAttribute('aria-label'), src: image.src }))
      try { await image.decode() } catch {}
      const decodedAt = performance.now()
      if (timing) {
        console.log('[media-scale-thumbnail] ' + JSON.stringify({ operation: 'decode-complete', wallTime: Date.now(), at: decodedAt, decodeMs: decodedAt - thumbnailDecodeAt, label: card.getAttribute('aria-label'), src: image.src }))
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        console.log('[media-scale-thumbnail] ' + JSON.stringify({ operation: 'paint-opportunity-after-decode', wallTime: Date.now(), at: performance.now(), sinceDecodeMs: performance.now() - decodedAt, label: card.getAttribute('aria-label'), src: image.src }))
      }
      return { src: image.src.slice(0, 80), naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, complete: image.complete }
    }))
  }, args.has('image-thumbnail-timing'))
  const capacityText = (await page.locator('.session-canvas__save-error').allInnerTexts()).join(' ')
  await imageMark('image-decode-complete')
  await finishCpuProfile(decodeProfile)
  await finishRenderTrace(decodeTrace)
  // A fitted image view can legitimately contain no media DOM. Targeted reveal
  // below validates playback without turning off the canvas windowing.
  const persistedCanvasNodes = await page.evaluate(async ({ source, sessionId }) => {
    const key = 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])
    const result = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
    if (result.error) return { key, count: null, error: result.error }
    if (!result.serialized) return { key, count: null }
    const stored = JSON.parse(result.serialized)
    return { key, count: Array.isArray(stored.nodes) ? stored.nodes.length : null, migrated: result.migrated }
  }, { source: 'remote:' + origin, sessionId })
  await finishPhase(`${cache}-${sample}-visible-image-decode`, stableViewStarted, { images, decoded: images.filter(image => image.naturalWidth > 0).length, capacityText, observedPersistedNodes: persistedCanvasNodes.count, fullRecoveryMs, note: 'Decoded images in a stable fitted view after complete publication recovery. Open-interactive is the separate first-screen metric.' })
  if (!images.length || images.some(image => !image.complete || image.naturalWidth <= 0)) throw new Error('Visible image decode validation failed')
  await startSampling()
  const restoredCanvasNodes = await page.evaluate(async ({ source, sessionId }) => {
    const key = 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])
    const result = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
    if (result.error) return { key, count: null, error: result.error }
    const stored = JSON.parse(result.serialized)
    return { key, count: stored.nodes.length, migrated: result.migrated }
  }, { source: 'remote:' + origin, sessionId })
  const mountedCanvasNodes = await page.locator('[data-canvas-node]').count()
  // On resume the persisted target already includes media nodes; adding them
  // again would validate a smaller canvas than the one that was actually saved.
  const capacity = capacityExpectation(
    resume ? requested.canvasNodes : recoveryPlan.imageNodes + recoveryPlan.paddingNotes,
    restoredCanvasNodes.count,
    mountedCanvasNodes,
    capacityText,
    resume ? 0 : manifest.videos.length + manifest.audio.length
  )
  await finishPhase(`${cache}-${sample}-complete-canvas-recovery`, recoveryStarted, { capacity, persistedCanvasNodes: restoredCanvasNodes, mountedCanvasNodes, requestedCanvasNodes: requested.canvasNodes, publicationNodes: recoveryPlan.imageNodes, paddingNotes: recoveryPlan.paddingNotes, note: 'Historical publications are progressively restored after the first visible image.' })
  if (!capacity.passed) throw new Error(`Canvas recovery validation failed: ${JSON.stringify(capacity)}`)
  if (requested.generatedMedia && !args.has('media-restore-only') && !args.has('canvas-only')) {
    await startSampling()
    await verifyCanvasMediaPlayback(cache, sample)
  }
  await page.getByTestId('toggle-canvas-workflow').click()
  const workflow = page.getByTestId('canvas-media-workflow')
  await workflow.waitFor({ timeout: 60000 })
  await workflow.getByTestId('workflow-tab-exports').click()
  await page.keyboard.press('Escape')
  const inspectorClose = page.locator('.session-canvas__prompt-inspector').getByRole('button', { name: '关闭详情', exact: true })
  if (await inspectorClose.count()) await inspectorClose.click()
  await startSampling()
  if (!args.has('verify-reopen') || args.has('verify-reopen-after-interactions')) await measureCanvasInteractions(cache, sample)
  if (args.has('canvas-only') && !args.has('verify-reopen')) {
    await closeApp()
    return interactive
  }
  await page.getByTestId('toggle-canvas-workflow').click()
  await startSampling()
  const avStarted = performance.now()
  const players = page.locator('.media-asset-player audio, .media-asset-player video')
  await players.first().waitFor({ timeout: 60000 })
  await page.waitForFunction(() => { const media = [...document.querySelectorAll('.media-asset-player audio[src], .media-asset-player video[src]')].filter(node => { const r = node.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && node.getAttribute('src') }); return media.length > 0 && media.every(node => node.readyState >= 1 && Number.isFinite(node.duration) && node.duration > 0) }, undefined, { timeout: 120000 })
  const media = await players.evaluateAll(nodes => nodes.filter(node => { const r = node.getBoundingClientRect(); return node.getAttribute('src') && r.bottom > 0 && r.top < innerHeight }).map(node => ({ kind: node.tagName.toLowerCase(), readyState: node.readyState, duration: node.duration, width: node.videoWidth ?? null, height: node.videoHeight ?? null, srcProtocol: new URL(node.src).protocol, error: node.error?.message ?? null })))
  if (!media.length || media.some(item => item.readyState < 1 || !Number.isFinite(item.duration) || item.duration <= 0 || item.error)) throw new Error(`Real media metadata validation failed: ${JSON.stringify(media)}`)
  const realStreamOnly = media.every(item => item.srcProtocol === 'aether-media:')
  await finishPhase(`${cache}-${sample}-visible-media-metadata`, avStarted, { media, realStreamOnly })
  if (!realStreamOnly) throw new Error('A visible media element did not use aether-media://')
  if (requested.generatedMedia && (args.has('media-restore-only') || !args.has('skip-media-restore'))) {
    await startSampling()
    await measureMediaPlayerInteractions(cache, sample)
  }
  await startSampling()
  await measureConversationInteractions(cache, sample)
  await page.screenshot({ path: path.join(fixture, `logs/${cache}-${sample}.png`) })
  if (args.has('verify-reopen') && sample + 1 === requested.samples) {
    await page.getByTestId('toggle-canvas-workflow').click()
    if (requested.canvasNodes < 2000) {
      await page.getByRole('button', { name: '添加便签', exact: true }).click()
    } else {
      // A full fixture has no notes. Free one real slot through the canvas UI;
      // a hidden note is not an editable target under viewport windowing.
      await showWorkspace('AI 画布')
      await page.getByRole('button', { name: '适应全部', exact: true }).click()
      await page.waitForTimeout(1000)
      const hit = await page.evaluate(() => {
        const viewport = document.querySelector('[data-testid="ai-canvas-viewport"]')?.getBoundingClientRect()
        if (!viewport) return null
        for (let row = 1; row < 10; row++) for (let column = 1; column < 12; column++) {
          const x = viewport.left + viewport.width * column / 12
          const y = viewport.top + viewport.height * row / 10
          const node = document.elementsFromPoint(x, y).map(element => element.closest('[data-canvas-node="image"]')).find(Boolean)
          if (node) return { id: node.getAttribute('data-node-id'), x, y }
        }
        return null
      })
      if (!hit) throw new Error('No clickable canvas image is visible after fitting the board')
      await page.mouse.click(hit.x, hit.y)
      await page.locator(`[data-canvas-node="image"][data-node-id="${hit.id}"]`).waitFor()
      await page.keyboard.press('Delete')
      await page.getByRole('button', { name: '添加便签', exact: true }).click()
    }
    const note = page.getByRole('textbox', { name: '便签内容', exact: true })
    const text = `LAST_EDIT_${Date.now()}_MUST_SURVIVE_QUIT`
    await note.fill(text)
    // Deliberately do not wait for the debounce or blur the editor. The normal
    // window close must flush this edit before main-process shutdown completes.
    await closeApp()
    const key = persistedCanvasNodes.key
    const file = path.join(profile, 'canvas-boards', `${hash(key)}.json`)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    const savedNote = saved.nodes.find(node => node.kind === 'note' && node.text === text)
    if (saved.nodes.length !== Math.min(2000, requested.canvasNodes + 1) || !savedNote) throw new Error('The final edit was not durable after normal Electron shutdown')
    const reopenedSnapshot = path.join(fixture, 'reopen-snapshot.json')
    // Keep the user's last camera, but retain a diagnostic snapshot that reveals
    // the note without allowing its offscreen DOM to look like a recovery loss.
    fs.writeFileSync(reopenedSnapshot, JSON.stringify({ ...saved, camera: { x: 24, y: 24, zoom: 1 }, manualCamera: true }))
    const revealCamera = { x: 120 - savedNote.x, y: 140 - savedNote.y, zoom: 1 }
    fs.writeFileSync(reopenedSnapshot, JSON.stringify({ ...saved, camera: revealCamera, manualCamera: true }))
    report.reopen = { persistedCamera: saved.camera, noteFoundAfterNormalClose: true, diagnosticRevealCamera: revealCamera }
    await launchApp({ seed: reopenedSnapshot }); await showWorkspace('AI 画布')
    const restored = page.getByRole('textbox', { name: '便签内容', exact: true })
    await restored.waitFor({ timeout: 120000 })
    const value = await restored.inputValue()
    report.reopen = { requestedCanvasNodes: requested.canvasNodes, persistedNodes: saved.nodes.length, restoredNote: value === text }
    save()
    if (value !== text) throw new Error('The final note is not visible after reopening Electron')
  } else {
    await closeApp()
  }
  return interactive
}
async function main() {
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i]
  if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`)
  args.set(key.slice(2), !process.argv[i + 1] || process.argv[i + 1].startsWith('--') ? true : process.argv[++i])
}
const count = (key, fallback, maximum = 2000) => {
  const value = Number(args.get(key) ?? fallback)
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new Error(`${key} must be 0..${maximum}`)
  return value
}
fixture = inside(args.get('fixture') ?? path.join(base, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`))
resume = args.has('fixture')
if (resume && !fs.existsSync(path.join(fixture, 'manifest.json'))) throw new Error('Prepared fixture has no manifest.json')
const original = resume ? JSON.parse(fs.readFileSync(path.join(fixture, 'manifest.json'), 'utf8')).requested : {}
requested = { images: count('images', original.images ?? 500), videos: count('videos', original.videos ?? 1), audio: count('audio', original.audio ?? 1), canvasNodes: count('canvas-nodes', original.canvasNodes ?? 500), samples: count('samples', original.samples ?? 1, 100), generatedMedia: args.has('generated-media') || Boolean(original.generatedMedia), largeMedia: args.has('large-media') || Boolean(original.largeMedia) }
if (requested.samples < 1) throw new Error('samples must be at least 1')
// Four independent inputs plus one generated output per real engine turn gives
// five image nodes. Real audio/video share the same total limit; real notes fill the remainder.
const capacityPlan = publicationCapacityPlan(requested.canvasNodes, requested.videos, requested.audio)
if (args.has('images') && requested.images !== capacityPlan.images) throw new Error(`This board requires exactly ${capacityPlan.images} distinct input images`)
requested.images = capacityPlan.images
requested.publicationNodes = capacityPlan.imageNodes
requested.paddingNotes = capacityPlan.paddingNotes
fs.mkdirSync(fixture, { recursive: true })
workspace = path.join(fixture, 'workspace'); profile = path.join(fixture, 'profile'); state = path.join(fixture, 'engine/state')
for (const directory of [workspace, profile, state, path.join(fixture, 'logs')]) fs.mkdirSync(directory, { recursive: true })
const tokenFile = path.join(fixture, 'instance-token')
token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8') : crypto.randomBytes(32).toString('hex')
if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, token)
const encryptionKeyFile = path.join(fixture, 'fixture-encryption-key')
if (!fs.existsSync(encryptionKeyFile)) fs.writeFileSync(encryptionKeyFile, crypto.randomBytes(32).toString('hex'))
report = { generatedAt: new Date().toISOString(), fixture, requested, scope: 'Real isolated engine, real Electron, synthetic unique fixtures. Vendor image endpoint only is loopback.', errors: [], requestFailures: [], httpErrors: [], phases: [], validationFailures: [] }
report.build = ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html'].map(file => ({ file, sha256: hash(fs.readFileSync(path.join(root, file))) }))
report.engineBuild = { file: '.e2e-tmp/thumbnail-baseline/engine-dist/main.js', sha256: hash(fs.readFileSync(path.join(engineDist, 'main.js'))) }
report.notes = ['OS file caches are never flushed; cold is process and thumbnail-cache cold.', 'MAX_CANVAS_NODES=2000 is the persisted-snapshot limit. Canvas DOM is windowed, so mounted nodes are measured independently and must not be treated as the persisted total.', 'rAF intervals are scheduling gaps, not FPS or INP; no forced GC.']
if (args.has('light-media-diagnostics')) report.notes.push('--light-media-diagnostics removes global Map/currentTime wrappers, media event tracing and React Fiber position reads. Product playback, seek, release, restore and DOM assertions remain enabled. This diagnostic A/B is not a clean baseline.')
if (args.has('persistence-boundary-detail')) report.notes.push('--persistence-boundary-detail records observation-window boundaries and starts trace attachment before rAF sampling. It separates renderer waits/reads from durable writes; this is not a clean performance baseline.')
if (args.has('image-boundary-detail')) report.notes.push('--image-boundary-detail records the real conversation-to-canvas navigation and each visible-image readiness/decode boundary. The full path is not relabeled as image decode time; this is a diagnostic sample, not a clean baseline.')
if (args.has('media-restore-only')) report.notes.push('--media-restore-only skips the separate canvas playback section only; archived media playback, seek, release and restoration are still fully exercised.')
if (args.has('verify-reopen-after-interactions')) report.notes.push('--verify-reopen-after-interactions retains the complete canvas interaction matrix on every sample and performs normal quit/reopen after the last sample, rather than replacing the last interaction matrix with reopen verification.')
try {
  if (resume) manifest = JSON.parse(fs.readFileSync(path.join(fixture, 'manifest.json'), 'utf8'))
  else await prepare()
  report.manifest = { images: manifest.images.length, videos: manifest.videos.length, audio: manifest.audio.length, imageHashesUnique: manifest.imageHashesUnique, ffmpeg: manifest.ffmpeg, prepareMs: manifest.prepareMs }
  save()
  if (args.has('prepare-only')) { console.log(`PREPARED ${path.join(fixture, 'manifest.json')}`); process.exitCode = 0 }
  else {
    if (!fs.existsSync(path.join(engineDist, 'main.js')) || !fs.existsSync(path.join(root, 'out/main/index.js'))) throw new Error('Real engine-dist and built out/ are required')
    // A development watcher may rebuild out/ while the real window is starting.
    // Keep every sample on one complete, immutable application build.
    appRoot = fs.mkdtempSync(path.join(fixture, 'frozen-app-'))
    fs.cpSync(path.join(root, 'out'), path.join(appRoot, 'out'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'aether-code', version: '1.0.0', main: './out/main/index.js' }))
    report.build = ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html'].map(file => ({ file, sha256: hash(fs.readFileSync(path.join(appRoot, file))) }))
    report.notes.push('The application out/ directory is frozen per probe run; concurrent development builds cannot replace its entry or assets.')
    instrumentFrozenBridge()
    const socket = createServer(); await new Promise(done => socket.listen(0, '127.0.0.1', done)); port = socket.address().port; await new Promise(done => socket.close(done)); origin = `http://127.0.0.1:${port}`
    json(path.join(profile, 'settings.json'), { engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: workspace, autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, appearance: 'light', thinkingMode: 'off' })
    await startEngine()
    await api('/workspace/bind', 'POST', { sessionId, workspaceRoot: workspace })
    if (!fs.existsSync(path.join(fixture, 'publication.json'))) await publishImages()
    else console.log('Resuming previously published real engine fixture')
    if (requested.generatedMedia && !fs.existsSync(path.join(fixture, 'generated-media-publication.json'))) await publishGeneratedMedia(await startProvider())
    else if (requested.generatedMedia) report.generatedMedia = JSON.parse(fs.readFileSync(path.join(fixture, 'generated-media-publication.json'), 'utf8'))
    await stopEngine()
    for (let sample = 0; sample < requested.samples; sample++) {
      // Cold means engine thumbnail-cache cold; deleting only this fixture is safe.
      if (sample === 0 && fs.existsSync(path.join(state, 'result-thumbnails'))) fs.renameSync(path.join(state, 'result-thumbnails'), path.join(fixture, `pre-run-thumbnails-${Date.now()}`))
      await startEngine(); await measure(sample === 0 ? 'cold' : 'warm', sample); await closeApp(); await stopEngine()
    }
    report.completed = true
  }
} catch (error) {
  report.failure = String(error.stack ?? error); console.error(report.failure)
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(fixture, 'logs/failure.png'), timeout: 5000 }).catch(() => {})
  process.exitCode = 1
} finally {
  report.finishedAt = new Date().toISOString(); report.machine = { platform: process.platform, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem() }
  save()
  await app?.close().catch(() => {}); await stopEngine().catch(() => {})
  if (provider) { provider.closeAllConnections(); if (provider.listening) await new Promise(done => provider.close(done)) }
  console.log(`REPORT ${reportFile()}`)
}
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
