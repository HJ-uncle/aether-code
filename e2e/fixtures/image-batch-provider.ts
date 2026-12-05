/** Only the two upstream HTTP services are simulated. The desktop, engine, database, image files and inputs remain real. */
import { createCanvas } from '@napi-rs/canvas'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export const batchChat = 'fixture-storyboard-chat',
  batchModel = 'fixture-storyboard-image'
export const requests = {
  seed: '先画一张老人站在木桥上手持可乐的图。',
  sequence: '再出三个连贯动作：老人放下可乐，接着直起身，最后向镜头走来。请一次发给我。',
  independent: '再画四张彼此独立的四季风景，每张不参考上一张；这一批先出能出的。',
  failure: '出三个连贯画面，第一张爷爷招手，第二张向右转，第三张走到树旁。',
  direct: '参考上一张图，老人把可乐放下，然后走过来，两个画面。',
  branch: '把这两张参考图中的老人和春天的原野合在一张新的画面里。'
} as const
export type Scenario = keyof typeof requests
export const scenes: Record<Scenario, readonly string[]> = {
  seed: ['同一位银发老人站在木桥上，右手拿着红色可乐瓶；机位与视线齐平。'],
  sequence: [
    '第一帧：老人弯腰，把手中红色可乐瓶放在木桥左侧。',
    '第二帧：延续上一帧；老人从弯腰姿势直起身，可乐瓶仍在脚边的桥板上。',
    '第三帧：延续刚刚直起身的那一帧，老人向镜头走近两步，瓶子留在身后。'
  ],
  independent: [
    '一幅独立的春季原野图。',
    '一幅独立的夏季海滨图。',
    '一幅独立的秋季树林图。',
    '一幅独立的冬季雪景图。'
  ],
  failure: ['老人举起左手向远处的人招手。', '老人从招手的姿势向右转身。', '老人转身后走到树旁。'],
  direct: ['direct-frame-one', 'direct-frame-two'],
  branch: [requests.branch]
}
export const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
// A different frame has recognisable pixels as well as a different SHA-256. This isn't a quality test of the model.
function draw(scenario: Scenario, index: number): Buffer {
  const c = createCanvas(240, 160),
    g = c.getContext('2d')
  const seasonal = ['#dce5c0', '#b9e3df', '#edcfb3', '#d9e2eb']
  g.fillStyle =
    scenario === 'independent'
      ? seasonal[index]
      : scenario === 'failure'
        ? '#e7d6cf'
        : scenario === 'direct'
          ? '#e2dcef'
          : '#d2e9ec'
  if (scenario === 'branch') g.fillStyle = '#b9c9e2'
  g.fillRect(0, 0, 240, 160)
  g.fillStyle = '#93b7a4'
  g.beginPath()
  g.moveTo(0, 96)
  g.lineTo(96, 42)
  g.lineTo(143, 72)
  g.lineTo(184, 47)
  g.lineTo(240, 86)
  g.lineTo(240, 110)
  g.lineTo(0, 110)
  g.fill()
  g.fillStyle = '#b8956e'
  g.fillRect(0, 110, 240, 50)
  if (scenario !== 'independent') {
    const leaned = (scenario === 'sequence' || scenario === 'direct') && index === 0,
      walking = (scenario === 'sequence' && index === 2) || (scenario === 'direct' && index === 1),
      x = walking ? 105 : 84,
      y = leaned ? 79 : 60
    const stroke = (points: number[][], color: string, w: number): void => {
      g.strokeStyle = color
      g.lineWidth = w
      g.lineCap = 'round'
      g.lineJoin = 'round'
      g.beginPath()
      g.moveTo(points[0][0], points[0][1])
      for (const [xx, yy] of points.slice(1)) g.lineTo(xx, yy)
      g.stroke()
    }
    stroke(
      [
        [x + 8, 106],
        [x + 4, 124],
        [x - (walking ? 12 : 1), 134]
      ],
      '#364756',
      7
    )
    stroke(
      [
        [x + 8, 106],
        [x + 14, 123],
        [x + (walking ? 24 : 16), 134]
      ],
      '#364756',
      7
    )
    stroke(
      [
        [x + 8, 105],
        [x + (leaned ? 23 : 9), y + 12]
      ],
      '#567c98',
      15
    )
    stroke(
      [
        [x + (leaned ? 21 : 11), y + 12],
        [x + 26, y + 21],
        [x + 36, leaned ? 108 : y + 21]
      ],
      '#b98a6f',
      5
    )
    g.fillStyle = '#cda38c'
    g.beginPath()
    g.arc(x + (leaned ? 26 : 8), y, 10, 0, Math.PI * 2)
    g.fill()
    g.fillStyle = '#eeeeea'
    g.beginPath()
    g.arc(x + (leaned ? 26 : 8), y - 2, 10, Math.PI, Math.PI * 2)
    g.fill()
    const bx = scenario === 'seed' ? x + 34 : 117,
      by = scenario === 'seed' ? y + 17 : 108
    g.fillStyle = '#a94449'
    g.fillRect(bx, by, 8, 19)
    g.fillRect(bx + 2, by - 4, 4, 6)
  }
  g.fillStyle = '#fcf7e9'
  g.fillRect(8, 8, 24, 20)
  g.fillStyle = '#334953'
  g.font = '13px sans-serif'
  g.fillText(String(index + 1), 15, 23)
  return c.toBuffer('image/png')
}
export type ImageCall = {
  scenario: Scenario
  frame: number
  route: string
  prompt: string
  refs: string[]
  count: number
  credentialMatched: boolean
}
interface WireMessage {
  role?: string
  content?: string | Array<{ type?: string; text?: string }>
  tool_call_id?: string
}
const words = (m: WireMessage): string =>
  typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join(' ')
async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    const b = Buffer.from(chunk)
    length += b.length
    if (length > 12 * 1024 * 1024) throw Error('Fixture upstream request too large')
    chunks.push(b)
  }
  return Buffer.concat(chunks)
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done))
  const a = server.address()
  if (!a || typeof a === 'string') throw Error('No test port')
  return 'http://127.0.0.1:' + a.port + '/v1'
}
async function close(server: Server): Promise<void> {
  if (server.listening) {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
}
function bad(res: ServerResponse, reason: string): void {
  if (!res.headersSent) res.writeHead(422, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: reason } }))
}
interface StoryboardProvider {
  chat: string
  image: string
  chatKey: string
  imageKey: string
  wires: ImageCall[]
  assets: Map<string, Buffer>
  attempts: Array<{ scenario: Scenario; id: string; tool: string }>
  results: Array<{ scenario: Scenario; id: string; text: string }>
  errors: string[]
  release: (prompt: string) => void
  releaseAll: () => void
  close: () => Promise<void>
}
export async function storyboardProvider(): Promise<StoryboardProvider> {
  const chatKey = randomBytes(20).toString('hex'),
    imageKey = randomBytes(20).toString('hex'),
    wires: ImageCall[] = [],
    errors: string[] = [],
    attempts: { scenario: Scenario; id: string; tool: string }[] = [],
    results: { scenario: Scenario; id: string; text: string }[] = [],
    scenarios = Object.keys(requests) as Scenario[]
  const assets = new Map<string, Buffer>(),
    gates = new Map<string, { wait: Promise<void>; release: () => void }>()
  for (const key of scenarios)
    for (const [i, prompt] of scenes[key].entries()) {
      assets.set(prompt, draw(key, i))
      if (key === 'sequence' || key === 'failure' || key === 'direct') {
        let release = (): void => {}
        const wait = new Promise<void>((done) => {
          release = done
        })
        gates.set(prompt, { release, wait })
      }
    }
  const textServer = createServer((req, res) => {
    void (async () => {
      const data = JSON.parse((await body(req)).toString()) as {
        model?: string
        tools?: Array<{
          function?: { name?: string; parameters?: { properties?: Record<string, unknown> } }
        }>
        stream?: boolean
        messages?: WireMessage[]
      }
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        req.headers.authorization !== 'Bearer ' + chatKey ||
        data.model !== batchChat
      )
        throw Error('Unexpected text transport/credentials')
      const messages = data.messages ?? [],
        i = messages.findLastIndex(
          (m) => m.role === 'user' && scenarios.some((k) => words(m).includes(requests[k]))
        ),
        scenario =
          i >= 0 && data.stream
            ? scenarios.find((k) => words(messages[i]).includes(requests[k]))
            : undefined
      const slots = data.tools?.map((t) => t.function?.name) ?? [],
        tools = messages.slice(i + 1).filter((m) => m.role === 'tool')
      if (
        JSON.stringify(messages).includes('data:image/') ||
        JSON.stringify(messages).includes('"type":"image_url"')
      )
        throw Error('Pixels were sent to the text-only model')
      let call: { id: string; name: string; args: Record<string, unknown> } | undefined
      if (scenario) {
        if (scenario === 'direct')
          throw Error('Direct image generation unexpectedly called the chat model')
        for (const tool of tools) {
          if (tool.tool_call_id && !results.some((r) => r.id === tool.tool_call_id))
            results.push({ scenario, id: tool.tool_call_id, text: words(tool).slice(0, 2048) })
        }
        const id = 'scene-' + scenario,
          done = (v: string): boolean => tools.some((t) => t.tool_call_id === v)
        if (!done(id)) {
          if (slots.includes('generate_image')) {
            const frames = scenes[scenario].slice(0, 3).map((prompt, n) => ({
              prompt,
              ...(scenario === 'sequence' || (scenario === 'failure' && n > 0)
                ? { useLastImage: true }
                : {})
            }))
            call = {
              id,
              name: 'generate_image',
              args: scenario === 'seed' ? { prompt: frames[0].prompt } : { frames }
            }
          } else if (slots.includes('load_tools') && !done(id + '-load'))
            call = { id: id + '-load', name: 'load_tools', args: { names: ['generate_image'] } }
          else throw Error('Missing generate_image for ' + scenario)
        } else if (
          scenario === 'independent' &&
          !done(id + '-fourth') &&
          slots.includes('generate_image')
        )
          call = {
            id: id + '-fourth',
            name: 'generate_image',
            args: { prompt: scenes.independent[3] }
          }
        if (call) attempts.push({ scenario, id: call.id, tool: call.name })
      }
      const text =
        scenario === 'failure'
          ? '第一张已保留，第二张未能完成。'
          : scenario === 'independent'
            ? '本批生成三张独立风景图。'
            : scenario === 'sequence'
              ? '三个连贯动作画面已完成。'
              : scenario
                ? '原图已经就绪。'
                : '老人放下可乐'
      const id = 'storyboard-' + randomBytes(3).toString('hex')
      if (data.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const chunk = (delta: unknown, finish_reason: string | null): string =>
          'data: ' +
          JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            model: batchChat,
            choices: [{ index: 0, delta, finish_reason }]
          }) +
          '\n\n'
        res.write(
          chunk(
            call
              ? {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      type: 'function',
                      id: call.id,
                      function: { name: call.name, arguments: JSON.stringify(call.args) }
                    }
                  ]
                }
              : { role: 'assistant', content: text },
            null
          )
        )
        res.write(chunk({}, call ? 'tool_calls' : 'stop'))
        if (scenario === 'sequence') {
          const [prompt_tokens, completion_tokens] = call?.name === 'load_tools' ? [100, 10]
            : call ? [1000, 20] : [1200, 30]
          res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: batchChat, choices: [],
            usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } }) + '\n\n')
        }
        res.end('data: [DONE]\n\n')
      } else
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            id,
            model: batchChat,
            object: 'chat.completion',
            choices: [
              { index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }
            ]
          })
        )
    })().catch((e) => {
      errors.push(String(e))
      bad(res, 'Invalid test text request')
    })
  })
  const imageServer = createServer((req, res) => {
    void (async () => {
      const data = await body(req),
        ct = String(req.headers['content-type'] ?? '')
      let model = '',
        prompt = '',
        count = 1
      const refs: string[] = []
      if (ct.startsWith('multipart/form-data')) {
        const f = await new Response(new Uint8Array(data), {
          headers: { 'content-type': ct }
        }).formData()
        prompt = String(f.get('prompt'))
        model = String(f.get('model'))
        count = Number(f.get('n') ?? 1)
        for (const v of f.values())
          if (typeof v !== 'string') refs.push(sha(Buffer.from(await v.arrayBuffer())))
      } else {
        const b = JSON.parse(data.toString()) as { model: string; prompt: string; n?: number }
        model = b.model
        prompt = b.prompt
        count = b.n ?? 1
      }
      const scenario = prompt.includes(requests.direct)
        ? 'direct'
        : scenarios.find((s) => scenes[s].includes(prompt))
      if (!scenario) throw Error('Unrecognized frame prompt on image wire: ' + prompt)
      const frame =
          scenario === 'direct'
            ? wires.filter((r) => r.scenario === 'direct').length + 1
            : scenes[scenario].indexOf(prompt) + 1,
        gateKey = scenes[scenario][frame - 1],
        route = req.url ?? '',
        credentialMatched = req.headers.authorization === 'Bearer ' + imageKey
      wires.push({ scenario, frame, route, prompt, count, refs, credentialMatched })
      if (
        req.method !== 'POST' ||
        !['/v1/images/generations', '/v1/images/edits'].includes(route) ||
        model !== batchModel ||
        !credentialMatched
      )
        throw Error('Unknown image transport/credential')
      if (count !== 1) throw Error('Unexpected multiple originals in a single provider request')
      if (!gateKey) throw Error('A direct request attempted to generate more images than ordered')
      await gates.get(gateKey)?.wait
      if (scenario === 'failure' && frame === 2) {
        bad(res, '测试供应商未能生成第二帧')
        return
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ b64_json: assets.get(gateKey)!.toString('base64') }] }))
    })().catch((e) => {
      errors.push(String(e))
      bad(res, 'Invalid test image request')
    })
  })
  try {
    const chat = await listen(textServer),
      image = await listen(imageServer)
    return {
      chat,
      image,
      chatKey,
      imageKey,
      wires,
      attempts,
      results,
      assets,
      errors,
      release: (prompt: string) => gates.get(prompt)?.release(),
      releaseAll: () => {
        for (const gate of gates.values()) gate.release()
      },
      close: async () => {
        for (const gate of gates.values()) gate.release()
        await Promise.all([close(textServer), close(imageServer)])
      }
    }
  } catch (e) {
    await Promise.all([close(textServer), close(imageServer)])
    throw e
  }
}
