import { describe, expect, it } from 'vitest'
import { resolveComposerEnterAction } from '../../conversation/shared/MentionInput'
import { sortOpenWithApps } from '../../workspace/open-with-preference'
import { sortSessionSidebarTasks } from '../../sessions/sidebar-task'
import type { SessionTask } from '../../sessions/state'
import type { OpenWithApp } from '@shared/ipc'

describe('Batch 3 renderer helpers (#9 / #11 / #12)', () => {
  it('promotes the last used open-with app to the top (#9)', () => {
    const apps: OpenWithApp[] = [
      { id: 'vscode', label: 'VS Code', available: true, category: 'editor' },
      { id: 'cursor', label: 'Cursor', available: true, category: 'editor' },
      { id: 'windows-terminal', label: 'Windows Terminal', available: true, category: 'terminal' }
    ]
    const sorted = sortOpenWithApps(apps, 'windows-terminal')
    expect(sorted.lastUsedId).toBe('windows-terminal')
    expect(sorted.apps.map((a) => a.id)).toEqual(['windows-terminal', 'vscode', 'cursor'])
    expect(sortOpenWithApps(apps, 'zed').lastUsedId).toBeNull()
  })

  it('preserves pinned position and updatedAt ordering after unarchive (#11)', () => {
    const makeTask = (id: string, updatedAt: number, pinned?: boolean): SessionTask => ({
      id,
      title: id,
      createdAt: updatedAt,
      updatedAt,
      draft: '',
      status: 'done',
      workspacePath: null,
      modelId: '',
      attachments: [],
      sources: [],
      ...(pinned ? { pinned: true } : {})
    })
    const tasks = [makeTask('old-pinned', 100, true), makeTask('newer', 300), makeTask('mid', 200)]
    expect(sortSessionSidebarTasks(tasks).map((t) => t.id)).toEqual(['old-pinned', 'newer', 'mid'])
  })

  it('resolves enter / mod-enter send modes and Ctrl+Shift+Enter single-shot delivery invert (#12)', () => {
    // Enter mode (default)
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false }, 'enter', false)).toBe('submit')
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: true, ctrlKey: false, metaKey: false }, 'enter', false)).toBe('newline')
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: true, ctrlKey: true, metaKey: false }, 'enter', false)).toBe('submit-invert')

    // Ctrl/Cmd+Enter mode
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false }, 'mod-enter', false)).toBe('newline')
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, ctrlKey: true, metaKey: false }, 'mod-enter', false)).toBe('submit')
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: true, ctrlKey: true, metaKey: false }, 'mod-enter', false)).toBe('submit-invert')

    // macOS Cmd+Enter / Cmd+Shift+Enter
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: true }, 'mod-enter', true)).toBe('submit')
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: true, ctrlKey: false, metaKey: true }, 'mod-enter', true)).toBe('submit-invert')

    // IME composing must never submit
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: true }, 'enter', false)).toBe('none')
  })
})
