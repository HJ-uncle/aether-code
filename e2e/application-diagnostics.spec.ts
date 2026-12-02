// Pure whitelist tests: no desktop process or Electron runtime is required.
import { test, expect } from '@playwright/test'
import { buildApplicationDiagnostics, formatApplicationDiagnostics } from '../src/shared/application-diagnostics'
import type { EngineSnapshot } from '../src/shared/ipc'

const privateEngine: EngineSnapshot = {
  mode: 'embedded', phase: 'ready', baseUrl: 'http://user:password@127.0.0.1:12323',
  port: 12323, pid: 4321, adopted: false, entryPath: 'C:\\private\\engine\\entry.js',
  runtimeSource: 'dev-sibling', version: '2.3.4', dataDir: 'C:\\Users\\private\\data',
  instanceId: 'instance-secret', accountId: 'account-secret', error: null, updatedAt: 0
}

const summary = buildApplicationDiagnostics({
  desktopVersion: '1.2.3', platform: 'win32', arch: 'x64', electronVersion: '39.2.6',
  chromiumVersion: '142.0.0.0', nodeVersion: '22.0.0', engine: privateEngine, graphicsMode: 'software'
})

test('诊断摘要仅返回白名单字段并注入桌面 app 版本', () => {
  expect(summary).toEqual({
    desktopVersion: '1.2.3', platform: 'win32', arch: 'x64', electronVersion: '39.2.6',
    chromiumVersion: '142.0.0.0', nodeVersion: '22.0.0', enginePhase: 'ready', engineMode: 'embedded',
    engineVersion: '2.3.4', engineLocalProcess: true, enginePreferredPort: null,
    enginePort: 12323, enginePortFallback: false, engineStartupStage: null, engineBuildId: null, graphicsMode: 'software'
  })
  expect(Object.keys(summary)).toHaveLength(16)
  expect(summary.desktopVersion).toBe('1.2.3')
})

test('复制文本不包含路径 URL 账号实例或凭据', () => {
  const serialized = JSON.stringify({ ...summary, enginePort: null })
  const formatted = formatApplicationDiagnostics(summary)
  for (const text of [serialized, formatted]) {
    expect(text).not.toContain('private')
    expect(text).not.toContain('password')
    expect(text).not.toContain('http:')
    expect(text).not.toContain('user:password')
    expect(text).not.toContain('4321')
    expect(text).not.toContain('instance-secret')
    expect(text).not.toContain('account-secret')
    expect(text).not.toMatch(/[A-Za-z]:\\/)
  }
  expect(formatted).toContain('本机引擎进程: 是')
  expect(formatted).toContain('图形模式: software')
  expect(formatted).toContain('实际或尝试端口: 12323')
  expect(summary).not.toHaveProperty('engineError')
})

test('远端及复用引擎不能误报为本应用拥有的本机进程', () => {
  for (const engine of [
    { ...privateEngine, mode: 'remote' as const, pid: null },
    { ...privateEngine, adopted: true },
    { ...privateEngine, pid: null }
  ]) {
    expect(buildApplicationDiagnostics({
      desktopVersion: '1.2.3', platform: 'win32', arch: 'x64', electronVersion: '39',
      chromiumVersion: '142', nodeVersion: '22', engine, graphicsMode: 'auto'
    }).engineLocalProcess).toBe(false)
  }
})
