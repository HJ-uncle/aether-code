/** Two network-only providers. Real Electron owns the model registry, run loop, uploads, publication and history. */
import { createCanvas } from '@napi-rs/canvas'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export const chatModel = 'fixture-text-only-tools',
  imageModel = 'gpt-image-2.6-sunburst'
export const prompts = {
  direct: '把这张瓶子参考图改成插画。',
  afterSwitch: '现在只用文字回复：可以继续。',
  reuse: '给我刚添加的小猫钓鱼原图里的小猫戴上帽子，其他保持不变。',
  directReuse: '用这张小猫钓鱼原图和历史瓶子素材重新绘制。',
  draw: '生成一张小猫钓鱼图',
  edit: '把鱼改成乌龟',
  mix: '参考我给你的瓶子图，把瓶子放在小猫旁边，其他保持不变',
  plain: '只用文字说明怎么教小猫钓鱼，不要生成图片。',
  off: '请生成一张新图，看看未指定出图模型时会怎样。'
} as const
export type Turn = keyof typeof prompts
export const digest = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
// Fixture art is deliberately distinct across all four images. Its pixels can be identified on disk, on the wire and in the actual Chromium viewer.
export function artwork(kind: 'draw' | 'edit' | 'mix' | 'bottle' | 'reuse'): Buffer {
  const c = createCanvas(240, 160),
    g = c.getContext('2d')
  const colors = {
    reuse: ['#e8cfcf', '#8b726b'],
    draw: ['#cfe9ec', '#317688'],
    edit: ['#c8e5c5', '#468d62'],
    mix: ['#dccfe8', '#776696'],
    bottle: ['#f8e6ba', '#a67c3c']
  }[kind]
  g.fillStyle = colors[0]
  g.fillRect(0, 0, c.width, c.height)
  g.fillStyle = colors[1]
  g.fillRect(0, 103, 240, 57)
  // Simple vector fixtures make it clear which input changed when a route is accidentally reused.
  const oval = (x: number, y: number, rx: number, ry: number, color: string): void => {
    g.fillStyle = color
    g.beginPath()
    g.ellipse(x, y, rx, ry, 0, 0, 2 * Math.PI)
    g.fill()
  }
  const line = (color: string, points: number[][], close = false): void => {
    g.beginPath()
    g.moveTo(points[0][0], points[0][1])
    points.slice(1).forEach(([x, y]) => g.lineTo(x, y))
    if (close) {
      g.closePath()
      g.fillStyle = color
      g.fill()
    } else {
      g.strokeStyle = color
      g.lineWidth = 3
      g.stroke()
    }
  }
  if (kind !== 'bottle') {
    oval(61, 105, 19, 24, '#bc8053')
    oval(61, 80, 16, 13, '#d49b69')
    line(
      '#d49b69',
      [
        [46, 80],
        [45, 61],
        [56, 71]
      ],
      true
    )
    line(
      '#d49b69',
      [
        [66, 71],
        [78, 61],
        [76, 79]
      ],
      true
    )
    oval(66, 78, 2, 2, '#342d35')
    line('#664d3e', [
      [69, 105],
      [114, 53],
      [145, 95]
    ])
  }
  if (kind === 'reuse')
    line(
      '#97875a',
      [
        [41, 74],
        [52, 54],
        [66, 54],
        [72, 68],
        [83, 74]
      ],
      true
    )
  if (kind === 'draw' || kind === 'reuse') {
    oval(156, 116, 12, 6, '#e99c53')
    line(
      '#e99c53',
      [
        [165, 116],
        [175, 109],
        [175, 123]
      ],
      true
    )
  }
  if (kind === 'bottle' || kind === 'mix') {
    g.strokeStyle = colors[1]
    g.lineWidth = 4
    g.beginPath()
    g.moveTo(104, 37)
    g.lineTo(104, 55)
    g.quadraticCurveTo(84, 65, 84, 78)
    g.lineTo(84, 111)
    g.quadraticCurveTo(84, 120, 94, 120)
    g.lineTo(145, 120)
    g.quadraticCurveTo(154, 120, 154, 110)
    g.lineTo(154, 78)
    g.quadraticCurveTo(154, 65, 134, 55)
    g.lineTo(134, 37)
    g.closePath()
    g.stroke()
    g.fillStyle = '#a67c3c'
    g.fillRect(100, 32, 38, 8)
  }
  if (kind === 'edit' || kind === 'mix') {
    const x = kind === 'edit' ? 151 : 117,
      y = kind === 'edit' ? 116 : 96
    oval(x, y, 15, 9, '#407357')
    oval(x + 16, y - 3, 5, 4, '#8dbe70')
    oval(x - 7, y + 8, 4, 2, '#8dbe70')
    oval(x + 6, y + 8, 4, 2, '#8dbe70')
  }
  return c.toBuffer('image/png')
}
interface TextReceipt {
  turn: Turn | null
  model: string
  advertised: boolean
  action: 'generate_image' | 'load_tools' | 'text' | 'rejected'
  imagePayload: string | null
  includesDirectHistory: boolean
  credentialMatched: boolean
}
interface ImageReceipt {
  turn: string
  route: string
  model: string
  credentialMatched: boolean
  inputs: string[]
  fields: string[]
}
interface WireText {
  role?: string
  content?: string | Array<{ type?: string; text?: string }>
  tool_call_id?: string
}
const flat = (m: WireText): string =>
  typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join(' ')
// Real text-only providers reject a typed image even when its URL is not inline. Check all turns,
// including tool results with an image embedded in a string, without retaining any pixel payload.
function imagePayload(value: unknown): string | null {
  if (typeof value === 'string') {
    if (/data:image\/[\w.+-]+(?:;[\w=.+-]+)*;base64,[a-z\d+/=]{12}/i.test(value))
      return 'image-data-url'
    for (const encoded of value.matchAll(/[a-z\d+/]{32,}={0,2}/gi)) {
      const b = Buffer.from(encoded[0].slice(0, 24), 'base64')
      if (
        b.readUInt32BE(0) === 0x89504e47 ||
        b.readUIntBE(0, 3) === 0xffd8ff ||
        /^GIF8[79]a/.test(b.toString('ascii', 0, 6)) ||
        (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP')
      )
        return 'image-base64'
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  for (const [key, item] of Object.entries(value)) {
    if (key === 'image_url' || key === 'input_image') return key
    if (key === 'type' && (item === 'image_url' || item === 'input_image' || item === 'image'))
      return item
    const found = imagePayload(item)
    if (found) return found
  }
  return null
}
async function raw(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const bytes of request) {
    const data = Buffer.from(bytes)
    size += data.length
    if (size > 12 * 1024 * 1024) throw Error('Fixture request too large')
    chunks.push(data)
  }
  return Buffer.concat(chunks)
}
const fail = (res: ServerResponse, status: number): void => {
  if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'Unexpected request to isolated provider' } }))
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', done)
  )
  const a = server.address()
  if (!a || typeof a === 'string') throw Error('Expected loopback port')
  return `http://127.0.0.1:${a.port}`
}
async function close(server: Server): Promise<void> {
  if (server.listening) {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
}
interface LocalProviders {
  keys: Record<'chat' | 'studio' | 'alternate', string>
  bytes: Record<'draw' | 'edit' | 'mix' | 'bottle' | 'reuse', Buffer>
  chat: string
  image: string
  textCalls: TextReceipt[]
  imageCalls: ImageReceipt[]
  errors: string[]
  close: () => Promise<void>
}
export async function providers(
  options: { allowAlternate?: boolean; beforeImageReply?: () => Promise<void>; reuseUsesLastImage?: boolean } = {}
): Promise<LocalProviders> {
  const keys = {
    chat: randomBytes(24).toString('hex'),
    studio: randomBytes(24).toString('hex'),
    alternate: randomBytes(24).toString('hex')
  }
  const textCalls: TextReceipt[] = [],
    imageCalls: ImageReceipt[] = [],
    errors: string[] = []
  const bytes = {
    reuse: artwork('reuse'),
    draw: artwork('draw'),
    edit: artwork('edit'),
    mix: artwork('mix'),
    bottle: artwork('bottle')
  }
  const text = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
        throw Error('Unexpected text route: ' + req.method + ' ' + req.url)
      const body = JSON.parse((await raw(req)).toString()) as {
        model: string
        stream?: boolean
        tools?: Array<{ function?: { name?: string } }>
        messages: WireText[]
      }
      const messages = body.messages ?? [],
        index = messages.findLastIndex(
          (m) => m.role === 'user' && Object.values(prompts).some((p) => flat(m).includes(p))
        )
      const prompt = index >= 0 ? flat(messages[index]) : '',
        turn = body.stream
          ? ((Object.keys(prompts) as Turn[]).find((key) => prompt.includes(prompts[key])) ?? null)
          : null
      const visible = (body.tools ?? []).map((t) => t.function?.name)
      const receipt: TextReceipt = {
        turn,
        model: body.model,
        advertised: visible.includes('generate_image'),
        action: 'text',
        imagePayload: imagePayload(messages),
        includesDirectHistory: messages.some(
          (m) => m.role === 'user' && flat(m).includes(prompts.direct)
        ),
        credentialMatched: req.headers.authorization === 'Bearer ' + keys.chat
      }
      textCalls.push(receipt)
      if (receipt.imagePayload) {
        receipt.action = 'rejected'
        throw Error('The text-only chat gateway received image input: ' + receipt.imagePayload)
      }
      if (!receipt.credentialMatched || receipt.model !== chatModel)
        throw Error('Text credentials or model did not match the chat connection')
      const completed = new Set(
        messages
          .slice(index + 1)
          .filter((m) => m.role === 'tool')
          .map((m) => m.tool_call_id)
      )
      let call:
        | { id: string; name: 'generate_image' | 'load_tools'; args: Record<string, unknown> }
        | undefined
      if (turn === 'draw' || turn === 'edit' || turn === 'mix' || turn === 'reuse') {
        if (!completed.has('fixture-' + turn)) {
          if (visible.includes('generate_image'))
            call = {
              id: 'fixture-' + turn,
              name: 'generate_image',
              args: {
                prompt: prompts[turn],
                ...(turn === 'edit' || turn === 'mix' || (turn === 'reuse' && options.reuseUsesLastImage)
                  ? { useLastImage: true } : {})
              }
            }
          else if (visible.includes('load_tools') && !completed.has('fixture-load-' + turn))
            call = {
              id: 'fixture-load-' + turn,
              name: 'load_tools',
              args: { names: ['generate_image'] }
            }
          else throw Error('Image tool was not offered to dialogue model: ' + turn)
        }
      }
      receipt.action = call?.name ?? 'text'
      const content =
        turn === 'afterSwitch'
          ? '可以继续。'
          : turn === 'off'
            ? '没有选用出图模型。'
            : turn === 'plain'
              ? '先选安静的水边，再把鱼饵放入水中。'
              : turn
                ? '图片已准备好。'
                : '小猫钓鱼'
      const id = 'fixture-' + textCalls.length,
        chunk = (delta: unknown, finish_reason: string | null): object => ({
          id,
          object: 'chat.completion.chunk',
          model: chatModel,
          choices: [{ index: 0, delta, finish_reason }]
        })
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(
          'data: ' +
            JSON.stringify(
              chunk(
                call
                  ? {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: call.id,
                          type: 'function',
                          function: { name: call.name, arguments: JSON.stringify(call.args) }
                        }
                      ]
                    }
                  : { role: 'assistant', content },
                null
              )
            ) +
            '\n\n'
        )
        res.write('data: ' + JSON.stringify(chunk({}, call ? 'tool_calls' : 'stop')) + '\n\n')
        res.end('data: [DONE]\n\n')
      } else
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            id,
            object: 'chat.completion',
            model: chatModel,
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
          })
        )
    })().catch((e) => {
      errors.push(String(e))
      fail(res, 400)
    })
  })
  const images = createServer((req, res) => {
    void (async () => {
      const route = req.url ?? '',
        data = await raw(req),
        type = String(req.headers['content-type'] ?? '')
      let model = '',
        prompt = ''
      const inputs: string[] = [],
        fields: string[] = []
      if (type.startsWith('multipart/form-data')) {
        const form = await new Response(new Uint8Array(data), {
          headers: { 'content-type': type }
        }).formData()
        model = String(form.get('model'))
        prompt = String(form.get('prompt'))
        for (const [name, value] of form) {
          if (typeof value === 'string') continue
          fields.push(name)
          inputs.push(digest(Buffer.from(await value.arrayBuffer())))
        }
      } else {
        const body = JSON.parse(data.toString())
        model = body.model
        prompt = body.prompt
        if (body.n !== 1) throw Error('Expected one original')
      }
      const turn = (['draw', 'edit', 'mix', 'direct', 'reuse'] as const).find(
          (k) => prompts[k] === prompt
        ) ?? (prompt.startsWith(prompts.directReuse) ? 'directReuse' : undefined),
        gateway =
          route.startsWith('/alternate/') && options.allowAlternate ? 'alternate' : 'studio',
        match = req.headers.authorization === 'Bearer ' + keys[gateway]
      imageCalls.push({
        turn: turn ?? 'unexpected',
        route,
        model,
        credentialMatched: match,
        inputs,
        fields
      })
      if (
        !turn ||
        !match ||
        model !== imageModel ||
        req.method !== 'POST' ||
        route !== '/' + gateway + '/v1/images/' + (turn === 'draw' ? 'generations' : 'edits')
      )
        throw Error('Unexpected image provider route, credential, model or prompt')
      if (
        turn === 'draw'
          ? inputs.length !== 0
          : turn === 'direct'
            ? inputs.length !== 1 || inputs[0] !== digest(bytes.bottle)
            : turn === 'edit'
              ? inputs.length !== 1 || inputs[0] !== digest(bytes.draw)
              : inputs.length !== 2 ||
                inputs[0] !== digest(turn === 'reuse' || turn === 'directReuse' ? bytes.draw : bytes.edit) ||
                inputs[1] !== digest(bytes.bottle)
      )
        throw Error('Wrong original image bytes forwarded: ' + turn)
      if (inputs.length > 1 && fields.some((f) => f !== 'image[]'))
        throw Error('Multiple input images must be forwarded as image[]')
      await options.beforeImageReply?.()
      const output = turn === 'direct' ? 'mix' : turn === 'directReuse' ? 'reuse' : turn
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          data: [{ b64_json: bytes[output].toString('base64') }]
        })
      )
    })().catch((e) => {
      errors.push(String(e))
      fail(res, 400)
    })
  })
  try {
    const chat = await listen(text),
      image = await listen(images)
    return {
      chat: chat + '/v1',
      image,
      keys,
      bytes,
      textCalls,
      imageCalls,
      errors,
      close: async () => {
        await Promise.all([close(text), close(images)])
      }
    }
  } catch (cause) {
    await Promise.all([close(text), close(images)])
    throw cause
  }
}
