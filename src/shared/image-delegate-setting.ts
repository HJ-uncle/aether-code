// Each window writes only its current endpoint/account. A partial map must not overwrite another account's pick.
export function mergeMediaDelegateSettings(
  value: unknown,
  current: Record<string, string> = {},
  strict = true,
  label = '出图模型'
): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (!strict) return { ...current }
    throw new Error(`${label}设置格式无效。`)
  }
  const entries = new Map(Object.entries(current))
  for (const [scope, id] of Object.entries(value)) {
    if (
      typeof id !== 'string' ||
      id.length > 512 ||
      scope.length > 8192 ||
      Array.from(id + scope).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    ) {
      if (strict) throw new Error(`${label}连接标识无效。`)
      continue
    }
    if (id) entries.set(scope, id)
    else entries.delete(scope)
  }
  return Object.fromEntries(entries)
}

export function mergeImageDelegateSettings(
  value: unknown,
  current: Record<string, string> = {},
  strict = true
): Record<string, string> {
  return mergeMediaDelegateSettings(value, current, strict, '出图模型')
}
