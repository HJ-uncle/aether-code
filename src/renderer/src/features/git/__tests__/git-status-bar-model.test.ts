import { describe, expect, test } from 'vitest'
import { createGitStore, type GitStoreState } from '@renderer/core/git/git-store'
import { buildGitStatusBarViewModel } from '../git-status-bar-model'

function makeState(patch: Partial<GitStoreState>): GitStoreState {
  const base = createGitStore().getGitState()
  return { ...base, ...patch }
}

describe('buildGitStatusBarViewModel', () => {
  test('hides widget when directory is not a Git repository', () => {
    const vm = buildGitStatusBarViewModel(makeState({ isRepo: false }))
    expect(vm.visible).toBe(false)
  })

  test('formats branch name, dirty markers (*, +, !), and behind/ahead sync counts like VS Code', () => {
    const vm = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'main',
        upstream: 'origin/main',
        behind: 4,
        ahead: 0,
        files: [
          {
            path: 'a.ts',
            changeType: 'modified',
            staged: false,
            stagedChange: null,
            unstagedChange: 'modified',
            binary: false
          },
          {
            path: 'b.ts',
            changeType: 'modified',
            staged: true,
            stagedChange: 'modified',
            unstagedChange: null,
            binary: false
          }
        ]
      })
    )

    expect(vm.visible).toBe(true)
    expect(vm.branch.label).toBe('main*+')
    expect(vm.branch.disabled).toBe(false)
    expect(vm.branch.spinning).toBe(false)
    expect(vm.sync.visible).toBe(true)
    expect(vm.sync.mode).toBe('sync')
    expect(vm.sync.icon).toBe('sync')
    expect(vm.sync.label).toBe('4↓ 0↑')
    expect(vm.sync.disabled).toBe(false)
    expect(vm.actions.changeCount).toBe(2)
    expect(vm.actions.conflictCount).toBe(0)
    expect(vm.actions.badgeLabel).toBe('2')
    expect(vm.actions.tooltip).toBe('Git 快捷操作 · 2 个变更')
    expect(vm.actions.ariaLabel).toBe('Git 快捷操作（2 个变更）')
  })

  test('hides change count badge when working tree is clean and formats conflicts / 99+ overflow', () => {
    const clean = buildGitStatusBarViewModel(makeState({ isRepo: true, branch: 'dev', files: [] }))
    expect(clean.actions.changeCount).toBe(0)
    expect(clean.actions.badgeLabel).toBe('')
    expect(clean.actions.tooltip).toBe('Git 快捷操作')
    expect(clean.actions.ariaLabel).toBe('Git 快捷操作')

    const withConflicts = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'dev',
        files: [
          {
            path: 'conflict.ts',
            changeType: 'modified',
            staged: false,
            stagedChange: 'modified',
            unstagedChange: 'modified',
            conflict: true,
            binary: false
          },
          {
            path: 'both.ts',
            changeType: 'modified',
            staged: true,
            stagedChange: 'modified',
            unstagedChange: 'modified',
            binary: false
          }
        ]
      })
    )
    expect(withConflicts.actions.changeCount).toBe(2)
    expect(withConflicts.actions.conflictCount).toBe(1)
    expect(withConflicts.actions.badgeLabel).toBe('2')
    expect(withConflicts.actions.tooltip).toBe('Git 快捷操作 · 2 个变更 · 1 个冲突')
    expect(withConflicts.actions.ariaLabel).toBe('Git 快捷操作（2 个变更，1 个冲突）')

    const overflow = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'dev',
        files: Array.from({ length: 120 }, (_, i) => ({
          path: `file-${i}.ts`,
          changeType: 'modified' as const,
          staged: false,
          stagedChange: null,
          unstagedChange: 'modified' as const,
          binary: false
        }))
      })
    )
    expect(overflow.actions.changeCount).toBe(120)
    expect(overflow.actions.badgeLabel).toBe('99+')
    expect(overflow.actions.tooltip).toBe('Git 快捷操作 · 120 个变更')
  })

  test('shows icon-only sync button when up to date with upstream', () => {
    const vm = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'dev',
        upstream: 'origin/dev',
        ahead: 0,
        behind: 0
      })
    )

    expect(vm.sync.visible).toBe(true)
    expect(vm.sync.mode).toBe('sync')
    expect(vm.sync.label).toBe('')
  })

  test('shows publish button when local branch has no upstream but repository has remotes', () => {
    const vm = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'feat/status-bar',
        upstream: null,
        remotes: [{ name: 'origin', url: 'https://example.invalid/repo.git' }]
      })
    )

    expect(vm.sync.visible).toBe(true)
    expect(vm.sync.mode).toBe('publish')
    expect(vm.sync.icon).toBe('cloud-upload-outline')
    expect(vm.sync.disabled).toBe(false)
  })

  test('hides sync button when branch has no upstream and no remotes exist', () => {
    const vm = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'local-only',
        upstream: null,
        remotes: []
      })
    )

    expect(vm.sync.visible).toBe(false)
    expect(vm.sync.mode).toBe('hidden')
  })

  test('disables both branch and sync buttons and spins active icon while Git operation is running', () => {
    const syncing = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'main',
        upstream: 'origin/main',
        behind: 2,
        ahead: 1,
        operation: 'sync'
      })
    )
    expect(syncing.busy).toBe(true)
    expect(syncing.branch.disabled).toBe(true)
    expect(syncing.branch.spinning).toBe(false)
    expect(syncing.sync.mode).toBe('syncing')
    expect(syncing.sync.spinning).toBe(true)
    expect(syncing.sync.disabled).toBe(true)
    expect(syncing.sync.label).toBe('2↓ 1↑')

    const checkingOut = buildGitStatusBarViewModel(
      makeState({
        isRepo: true,
        branch: 'main',
        upstream: 'origin/main',
        operation: 'checkout'
      })
    )
    expect(checkingOut.busy).toBe(true)
    expect(checkingOut.branch.spinning).toBe(true)
    expect(checkingOut.branch.disabled).toBe(true)
    expect(checkingOut.sync.disabled).toBe(true)
  })
})
