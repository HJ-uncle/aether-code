export const imageHeaderLimit = 16
export type ImageHeaderPatch = Record<string, string | null>

const reserved = new Set([
  'authorization', 'x-api-key', 'cookie', 'cookie2', 'host', 'content-type', 'content-length',
  'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect'
])

export function requestHeaderName(name: unknown): string {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name)) {
    throw new Error('请求头名称只能包含英文字母、数字和连字符，最长 64 字符。')
  }
  const lower = name.toLowerCase()
  if (reserved.has(lower) || /^(?:forwarded|x-forwarded-|x-aether-|proxy-|sec-)/.test(lower)) {
    throw new Error('不能用自定义请求头覆盖标准鉴权、连接或转发字段。')
  }
  return lower
}

export function requestHeaderValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[^\x20-\x7e\xa0-\xff]/.test(value)) {
    throw new Error('请求头值须为 1–4096 个字符，不能包含控制字符或非 HTTP 字符。')
  }
  return value.trim()
}
