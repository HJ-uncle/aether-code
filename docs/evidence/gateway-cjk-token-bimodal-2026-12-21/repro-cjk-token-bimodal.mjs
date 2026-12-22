#!/usr/bin/env node
import { createHash } from 'node:crypto'

const model = process.env.NEON_MODEL || 'gemini-4-neon'
const protocol = process.env.NEON_PROTO || 'chat'
const suite = process.env.NEON_SUITE || 'report'
const repeat = Number(process.env.NEON_REPEAT || (suite === 'grok-control' ? 8 : 12))
const timeoutMs = suite === 'grok-control' ? 90_000 : 60_000

function failConfig(message) {
  console.error(message)
  process.exit(2)
}

if (!['chat', 'responses'].includes(protocol)) failConfig('NEON_PROTO must be chat or responses')
if (!['report', 'scan', 'grok-control'].includes(suite)) failConfig('NEON_SUITE must be report, scan, or grok-control')
if (suite === 'grok-control' && protocol !== 'responses') failConfig('The grok-control suite requires Responses')
if (!Number.isSafeInteger(repeat) || repeat < 2) failConfig('NEON_REPEAT must be an integer of at least 2')

let url
try {
  const base = new URL(process.env.NEON_BASE_URL || '')
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error()
  if (/\/(?:chat\/completions|responses)\/*$/.test(base.pathname)) throw new Error()
  const endpoint = protocol === 'responses' ? 'responses' : 'chat/completions'
  url = `${base.href.replace(/\/+$/, '')}/${endpoint}`
} catch {
  failConfig('NEON_BASE_URL must be an HTTP(S) API prefix, without credentials, a query, or the request endpoint')
}

let headers
try {
  const extra = JSON.parse(process.env.NEON_EXTRA_HEADERS || '{}')
  if (!extra || typeof extra !== 'object' || Array.isArray(extra) || Object.values(extra).some(value => typeof value !== 'string')) throw new Error()
  headers = new Headers(extra)
  headers.set('Content-Type', 'application/json')
  if (process.env.NEON_API_KEY) headers.set('Authorization', `Bearer ${process.env.NEON_API_KEY}`)
} catch {
  failConfig('Invalid request headers; NEON_EXTRA_HEADERS must be a JSON object with string values')
}

const SYS_EN = 'You are a probe. Answer with the single word OK. Never call tools.'
const SYS_ZH = '你是一个探针。只用「好」一个字回答。不要调用任何工具。'
const EN_LINE = 'Line {i}: the quick brown fox jumps over the lazy dog near the river bank at dawn.'
const ZH_LINE = '第{i}行：敏捷的棕色狐狸在黎明时分跃过河岸边那只懒散的狗，随后消失在薄雾笼罩的树林里。'
const lines = (template, n) => Array.from({ length: n }, (_, i) => template.replace('{i}', String(i))).join('\n')
const enLong = `${lines(EN_LINE, 180)}\nReply OK.`
const zhShort = lines(ZH_LINE, 90)
const zhLong = `${lines(ZH_LINE, 180)}\n请回答：好`
const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
const fn = { name: 'read_file', description: 'Read a file.', parameters }
const tools = protocol === 'responses'
  ? [{ type: 'function', ...fn, strict: false }]
  : [{ type: 'function', function: fn }]

function request(text, { system = SYS_EN, cap = 8, temperature } = {}) {
  const roles = [{ role: 'system', content: system }, { role: 'user', content: text }]
  const body = protocol === 'responses'
    ? { model, input: roles.map(({ role, content }) => ({ role, content: [{ type: 'input_text', text: content }] })), tools, max_output_tokens: cap, stream: false }
    : { model, messages: roles, tools, max_tokens: cap, stream: false }
  if (temperature !== undefined) body.temperature = temperature
  return JSON.stringify(body)
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null

async function once(body) {
  const started = Date.now()
  try {
    const res = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return { error: `HTTP ${res.status}` }
    }
    let data
    try { data = await res.json() } catch (error) {
      return { error: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'INVALID_JSON' }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.error || ['failed', 'cancelled'].includes(data.status)) return { error: 'INVALID_RESPONSE' }
    const usage = data.usage ?? {}
    const input = protocol === 'responses' ? usage.input_tokens : usage.prompt_tokens
    const cache = protocol === 'responses' ? usage.input_tokens_details?.cached_tokens : usage.prompt_tokens_details?.cached_tokens
    const result = { input: count(input), cache: count(cache), ms: Date.now() - started }
    if (suite === 'grok-control') {
      const output = Array.isArray(data.output) ? data.output : []
      result.out = count(usage.output_tokens)
      result.reasoning = count(usage.output_tokens_details?.reasoning_tokens)
      result.replyChars = output.filter(item => item?.type === 'message' && Array.isArray(item.content))
        .flatMap(item => item.content)
        .reduce((total, item) => total + (item?.type === 'output_text' && typeof item.text === 'string' ? item.text.length : 0), 0)
      result.finish = data.incomplete_details?.reason === 'max_output_tokens' ? 'incomplete:max_output_tokens'
        : data.incomplete_details?.reason || data.status === 'incomplete' ? 'incomplete:other'
        : output.length ? 'completed' : 'empty'
    }
    return result
  } catch (error) {
    return { error: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'REQUEST_FAILED' }
  }
}

async function cell(label, text, runs, options) {
  const body = request(text, options)
  const hash = createHash('sha256').update(body, 'utf8').digest('hex')
  const inputs = []
  console.log(`\n[${label}] chars=${text.length} repeat=${runs} body_sha256=${hash}`)
  for (let k = 0; k < runs; k++) {
    const r = await once(body)
    if (r.error || r.input === null) {
      console.log(`  #${k} INVALID ${r.error ?? 'MISSING_OR_INVALID_INPUT_USAGE'}`)
      continue
    }
    inputs.push(r.input)
    const output = suite === 'grok-control'
      ? ` out=${r.out ?? 'n/a'} reasoning=${r.reasoning ?? 'n/a'} replyChars=${r.replyChars} finish=${r.finish}` : ''
    console.log(`  #${k} input=${r.input} cacheRead=${r.cache ?? 'n/a'}${output} ${r.ms}ms`)
  }
  const distinct = [...new Set(inputs)].sort((a, b) => a - b)
  const jump = distinct.length ? distinct.at(-1) - distinct[0] : null
  const verdict = inputs.length < runs ? 'INSUFFICIENT'
    : distinct.length === 2 && jump === 701 ? 'MATCH_701'
    : distinct.length === 1 ? 'SINGLE_VALUE' : 'OTHER_VARIATION'
  console.log(`  => valid=${inputs.length}/${runs} distinct=[${distinct.join(' / ')}] jump=${jump ?? 'n/a'} verdict=${verdict}`)
  if (verdict === 'INSUFFICIENT') process.exitCode = 1
}

console.log(`suite=${suite} protocol=${protocol} model=${model}`)
if (suite === 'report') {
  await cell('A en n=180 (control)', enLong, 6)
  await cell('B zh n=90 (short control)', `${zhShort}\n请回答：好`, 6)
  await cell('C zh n=180 (probe)', zhLong, repeat)
  await cell('D zh n=90 spaced (control)', `${[...zhShort].join(' ')}\n请回答：好`, 6)
  await cell('E zh n=300 (probe)', `${lines(ZH_LINE, 300)}\n请回答：好`, 6)
} else if (suite === 'scan') {
  const cap = model.startsWith('gpt-') ? 128 : 8
  const preflight = await once(request('ping', { cap }))
  if (preflight.error) {
    console.error(`Preflight failed: ${preflight.error}`)
    process.exit(1)
  }
  await cell('A en n=180 (control)', enLong, repeat, { cap })
  await cell('C zh n=180 (probe)', zhLong, repeat, { cap, system: SYS_ZH })
} else {
  await cell('A long en default', enLong, repeat)
  await cell('B long en temperature=0', enLong, repeat, { temperature: 0 })
  await cell('C long zh default', zhLong, repeat)
  await cell('D long zh temperature=0', zhLong, repeat, { temperature: 0 })
  await cell('E short en default', 'Reply OK.', repeat)
  await cell('F long en temperature=0 cap=400', enLong, repeat, { temperature: 0, cap: 400 })
}
