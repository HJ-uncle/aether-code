import { afterEach, expect, it, vi } from 'vitest'
import { resolveTaskMode, saveAgentTaskMode } from '../../features/conversation/shared/task-mode-store'

const developer = 'builtin:developer'
afterEach(() => vi.unstubAllGlobals())

it('shares one default across Agents, independent of legacy settings', () => {
  for (const taskModeWork of [false, true]) {
    const settings = { taskModeWork, taskModeCode: !taskModeWork, lastAgentId: 'old-agent' }
    for (const agentId of ['', developer, 'without-override']) {
      expect(resolveTaskMode({ settings, agentId, source: 'default' })).toBe(taskModeWork)
    }
  }
})

it('does not turn a stale developer identity entry into a second default', () => {
  const stored = JSON.stringify({ [developer]: false })
  vi.stubGlobal('localStorage', { getItem: () => stored })
  const settings = { taskModeWork: true }
  expect(resolveTaskMode({ settings, agentId: developer, source: 'legacy' })).toBe(true)
})

it('honors explicit true and false only for the selected Agent on that engine', () => {
  const storage = { getItem: () => null, setItem: vi.fn() }
  vi.stubGlobal('localStorage', storage)
  const agentId = 'custom'
  const source = 'engine-a'
  for (const enabled of [false, true]) {
    saveAgentTaskMode(agentId, enabled, source)
    const settings = { taskModeWork: !enabled, lastAgentId: agentId }
    expect(resolveTaskMode({ settings, agentId, source })).toBe(enabled)
    expect(resolveTaskMode({ settings, agentId: developer, source })).toBe(!enabled)
    expect(resolveTaskMode({ settings, agentId, source: 'engine-b' })).toBe(!enabled)
  }
  expect(storage.setItem).toHaveBeenLastCalledWith('aether:agentTaskMode:engine-a', JSON.stringify({ custom: true }))
})
