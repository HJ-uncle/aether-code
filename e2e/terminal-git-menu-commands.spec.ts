// Pure menu gating: no Electron, terminal PTY, workspace IPC or Git process.
import { test, expect } from '@playwright/test'
import { isTerminalMenuCommandEnabled, TERMINAL_MENU_COMMANDS, type TerminalMenuTarget } from '../src/renderer/src/features/terminal/terminal-menu'
import { getVisibleTerminalMenuSessions, selectVisibleTerminalMenuSession, setTerminalMenuTarget } from '../src/renderer/src/features/terminal/terminal-menu'
import { GIT_MENU_COMMANDS, isGitMenuCommandEnabled, type GitMenuTarget } from '../src/renderer/src/features/git/git-menu'
import type { GitStoreState } from '../src/renderer/src/core/git/git-store'

const terminal: TerminalMenuTarget = {
  id: 'current', title: 'Current', selection: '', output: 'output', status: 'running',
  canCreate: true, creating: false, attaching: false, canAddToChat: true, visibleCount: 2,
  sessions: [{ id: 'current', title: 'Current' }, { id: 'other', title: 'Other' }]
}

test('终端切换仅接受已发布可见列表中的实例', () => {
  let selected = ''
  const dispose = setTerminalMenuTarget(terminal, {
    rename: () => undefined, addOutputToChat: () => undefined, restart: () => undefined,
    closeAll: () => undefined, copy: () => undefined, selectAll: () => undefined,
    closeOthers: () => undefined, select: id => { selected = id }
  })
  expect(getVisibleTerminalMenuSessions().map(session => session.id)).toEqual(['current', 'other'])
  selectVisibleTerminalMenuSession('other')
  selectVisibleTerminalMenuSession('background')
  expect(selected).toBe('other')
  dispose()
  selectVisibleTerminalMenuSession('other')
  expect(getVisibleTerminalMenuSessions()).toEqual([])
})

test('终端命令只按当前可见实例的连接、输出与创建状态启用', () => {
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.clear, null)).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.copy, terminal)).toBe(true)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.copy, { ...terminal, selection: '', output: '' })).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.paste, terminal)).toBe(true)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.paste, { ...terminal, status: 'exited' })).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.reconnect, { ...terminal, status: 'disconnected' })).toBe(true)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.reconnect, { ...terminal, status: 'reconnecting' })).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.restart, { ...terminal, creating: true })).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.closeOthers, { ...terminal, visibleCount: 1 })).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.addOutputToChat, { ...terminal, attaching: true })).toBe(false)
  expect(isTerminalMenuCommandEnabled(TERMINAL_MENU_COMMANDS.addOutputToChat, { ...terminal, canAddToChat: false })).toBe(false)
})

const git = {
  cwd: '/project', isRepo: true, loaded: true, loading: false, files: [],
  branch: 'main', upstream: 'origin/main', committing: false, operation: '', commitMessage: 'message'
} as GitStoreState
const target: GitMenuTarget = {
  active: true, unavailable: false, initializing: false, batchBusy: false, remoteBusy: false, git,
  selectedWorktreePaths: [], selectedStagedPaths: [], selectedDiscardablePaths: [], canClone: true,
  commit: { commitStaged: false, commitAll: false, fetch: true, pull: true, push: true, sync: true, publish: false }
}

test('Git 菜单只接受可见仓库，提交严格采用提交条提供的真实条件', () => {
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.refresh, target)).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.refresh, { ...target, active: false })).toBe(false)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.refresh, { ...target, unavailable: true })).toBe(false)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.commitAll, { ...target, git: { ...git, commitMessage: 'filled' }, commit: { ...target.commit!, commitAll: true } })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.commitAll, { ...target, commit: undefined })).toBe(false)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.commitStaged, { ...target, commit: { ...target.commit!, commitStaged: true } })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.commitStaged, target)).toBe(false)
})

test('Git 选择与批量写操作沿用面板分组及 busy 状态', () => {
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.stageSelected, { ...target, selectedWorktreePaths: ['a.ts'] })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.unstageSelected, { ...target, selectedStagedPaths: ['a.ts'] })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.discardSelected, { ...target, selectedDiscardablePaths: ['a.ts'] })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.discardSelected, { ...target, selectedDiscardablePaths: ['a.ts'], batchBusy: true })).toBe(false)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.stageAll, { ...target, git: { ...git, files: [{ path: 'a.ts', staged: false, unstagedChange: 'modified' } as GitStoreState['files'][number]] } })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.checkout, { ...target, git: { ...git, operation: 'checkout' } })).toBe(false)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.init, { ...target, git: { ...git, isRepo: false } })).toBe(true)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.init, { ...target, git: { ...git, isRepo: false, loaded: false } })).toBe(false)
  expect(isGitMenuCommandEnabled(GIT_MENU_COMMANDS.clone, { ...target, canClone: false })).toBe(false)
})
