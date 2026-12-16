import { sanitizeDiagnostic } from './issue-diagnostics'

// Match only at error presentation boundaries, never on arbitrary document or terminal text.
const translations: [RegExp, string][] = [
  [/\b(?:EACCES|EPERM|ACCESS_DENIED|PERMISSION_DENIED|FORBIDDEN)\b|permission denied|access (?:is )?denied|operation not permitted|\b403\b/i, '权限不足，请检查访问权限。'],
  [/\b(?:401|unauthorized|unauthenticated)\b|invalid api key|authentication failed|token expired/i, '身份验证未通过，请检查登录状态或密钥配置。'],
  [/\b(?:ENOENT|FILE_NOT_FOUND|DIRECTORY_NOT_FOUND)\b|no such file or directory|file not found/i, '找不到文件或目录，请检查路径。'],
  [/\b(?:ENOSPC|EDQUOT)\b|no space left/i, '可用存储空间不足。'],
  [/\bEBUSY\b|resource busy/i, '文件或资源正被占用，请稍后再试。'],
  [/\bEEXIST\b|already exists/i, '目标已存在，请检查名称或路径。'],
  [/\bEROFS\b|read-only file system/i, '文件系统为只读，无法保存更改。'],
  [/\b(?:EDIT_VERSION_CONFLICT|WRITE_VERSION_CONFLICT|HASH_MISMATCH)\b|file has changed/i, '文件已更改，请重新读取最新内容后再修改。'],
  [/\b(?:404|NOT_FOUND)\b|not found/i, '找不到所请求的资源。'],
  [/\b(?:429|RATE_LIMIT_EXCEEDED)\b|too many requests|rate limit/i, '请求过于频繁，请稍后再试。'],
  [/\b(?:413|EFBIG)\b|payload too large|file too large/i, '内容过大，超出了允许的大小。'],
  [/\b(?:408|504|ETIMEDOUT|ERR_TIMED_OUT|TIMEOUT)\b|timed out/i, '等待响应超时，请先核对操作结果。'],
  [/\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED)\b|connection refused/i, '连接被拒绝，请确认服务已启动。'],
  [/\b(?:ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_CONNECTION_\w+|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|NETWORK_ERROR)\b|failed to fetch|fetch failed|network(?: request)? error|socket hang up/i, '暂时无法连接，请检查网络或服务状态。'],
  [/\b(?:500|502|503|INTERNAL_SERVER_ERROR|SERVICE_UNAVAILABLE)\b|bad gateway|service unavailable|internal server error/i, '服务暂时不可用，请稍后再试。'],
  [/\b(?:400|422|INVALID_ARGUMENTS?|INVALID_PARAMS)\b|bad request|invalid (?:argument|parameter|request)/i, '请求参数无效，请检查输入。'],
  [/expected (?:property name|double-quoted property name|',' or '}'|':' after property name)|not valid json|unterminated string in json/i, 'JSON 格式不正确，请检查输入。'],
  [/invalid json|unexpected token|unexpected end of json/i, '数据格式不正确，无法解析。'],
  [/\b(?:AbortError|ERR_ABORTED)\b|operation was aborted/i, '操作已中断。']
]

/** Plain-text surfaces cannot host diagnostics. Never concatenate the cause into their labels. */
export function errorSummary(raw: string, fallback = '操作未完成'): string {
  const { message } = localizedError(raw, fallback)
  return message.replace(/：请查看诊断详情。$/, '').split(/\r?\n/, 1)[0].slice(0, 120)
}

export function localizedError(raw: string, fallback = '操作未完成，请查看诊断详情。'): { message: string; diagnostic?: string } {
  const text = raw.trim()
  if (!text) return { message: fallback }
  const diagnostic = sanitizeDiagnostic(text)
  const chinese = /\p{Script=Han}/u.test(text)
  const technical = /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b|\b(?:error|failed|exception|code|undefined|null|HTTP)\b|[A-Za-z]+Error\b|[a-zA-Z]{2,}(?: +[a-zA-Z]{2,}){2,}|[：:]\s*[a-zA-Z][\w.-]*\s+[a-zA-Z]|[（(]\d{3,}[）)]/i.test(text)
  const prefix = /^([\p{Script=Han}]{0,24}(?:失败|异常|出错|不可用))[：:]/u.exec(text)?.[1]
  const sample = text.slice(0, 2048)
  const reason = translations.find(([pattern]) => pattern.test(sample))?.[1]
  const englishDetail = /(?:[：:]|\n)\s*[A-Za-z][\w.-]*(?:\s+[A-Za-z][\w.-]*)*\s*[!！。]?\s*$|^[a-z]+(?: [a-z]+)+[：:]/i.test(text)
  if (chinese && !technical && !englishDetail && !prefix && !reason && text === diagnostic) return { message: text }
  if (prefix && !technical && !englishDetail && !reason && text === diagnostic && /\p{Script=Han}/u.test(text.slice(prefix.length))) return { message: text }
  return { message: prefix ? `${prefix}：${reason ?? '请查看诊断详情。'}` : reason ?? fallback, diagnostic }
}
