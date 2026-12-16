// 中文错误映射、技术原文、可读说明及脱敏边界。
import { test, expect } from '@playwright/test'
import { localizedError } from '../src/renderer/src/core/errors/localized-error'

test('按错误原因解释英文和带中文前缀的异常', () => {
  for (const [source, hint] of [['EACCES: permission denied', '权限不足'], ['连接失败：Failed to fetch', '连接失败：暂时无法连接'], ['ENOENT: missing', '找不到文件'], ['HTTP 429', '请求过于频繁'], ['保存失败：ETIMEDOUT', '等待响应超时']]) {
    const value = localizedError(source)
    expect(value.message).toContain(hint)
    expect(value.diagnostic).toBe(source)
  }
})
test('未知错误用中文兜底，诊断保留原文并脱敏', () => {
  const raw = 'Unknown adapter fault\nAuthorization: Bearer privateValue'
  const value = localizedError(raw, '预览失败')
  expect(value.message).toBe('预览失败')
  expect(value.diagnostic).toContain('Unknown adapter fault')
  expect(value.diagnostic).not.toContain('privateValue')
  expect(localizedError('保存失败：Quux').message).not.toContain('Quux')
  expect(localizedError('MCP 配置未保存')).toEqual({ message: 'MCP 配置未保存' })
})
