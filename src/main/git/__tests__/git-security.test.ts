import { describe, expect, it } from 'vitest'
import {
  hardenGitArgs,
  isGitHookAllowedCommand,
  nullGitHooksPath,
  resolveGitSubcommand
} from '../git-security'

describe('git-security hardenGitArgs', () => {
  it('resolves the real git subcommand past global options', () => {
    expect(resolveGitSubcommand(['status', '--porcelain'])).toBe('status')
    expect(resolveGitSubcommand(['-c', 'core.quotePath=false', '-C', '/repo', 'diff', '--cached'])).toBe('diff')
    expect(resolveGitSubcommand(['--no-pager', 'commit', '-m', 'feat: test'])).toBe('commit')
    expect(resolveGitSubcommand(['--'])).toBeUndefined()
  })

  it('disables hooks and fsmonitor for read-only, probe, worktree and clone commands', () => {
    const winStatus = hardenGitArgs(['status', '--porcelain=v2'], { platform: 'win32' })
    expect(winStatus).toEqual([
      '-c', 'safe.bareRepository=explicit',
      '-c', 'core.hooksPath=NUL',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.quotePath=false',
      'status', '--porcelain=v2'
    ])

    const posixClone = hardenGitArgs(['clone', '--progress', '--', 'https://example.com/a.git', '/tmp/a'], {
      platform: 'linux'
    })
    expect(posixClone).toEqual([
      '-c', 'safe.bareRepository=explicit',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.quotePath=false',
      'clone', '--progress', '--', 'https://example.com/a.git', '/tmp/a'
    ])

    expect(isGitHookAllowedCommand(['rev-parse', '--show-toplevel'])).toBe(false)
    expect(isGitHookAllowedCommand(['worktree', 'list', '--porcelain', '-z'])).toBe(false)
    expect(isGitHookAllowedCommand(['grep', '-n', 'foo'])).toBe(false)
  })

  it('preserves repository hooks for explicit user write commands while still blocking bare repo hijack', () => {
    for (const cmd of ['commit', 'push', 'merge', 'rebase', 'checkout', 'switch', 'pull', 'cherry-pick']) {
      const hardened = hardenGitArgs([cmd], { platform: 'win32' })
      expect(hardened).toContain('safe.bareRepository=explicit')
      expect(hardened.join(' ')).not.toContain('core.hooksPath=')
      expect(hardened.join(' ')).not.toContain('core.fsmonitor=')
    }
  })

  it('supports explicit allowHooks override and avoids duplicating existing -c entries', () => {
    const forcedDisable = hardenGitArgs(['commit', '-m', 'auto'], {
      allowHooks: false,
      platform: 'darwin',
      quotePathFalse: false
    })
    expect(forcedDisable).toEqual([
      '-c', 'safe.bareRepository=explicit',
      '-c', `core.hooksPath=${nullGitHooksPath('darwin')}`,
      '-c', 'core.fsmonitor=false',
      'commit', '-m', 'auto'
    ])

    const alreadyHasQuote = hardenGitArgs(['-c', 'core.quotePath=false', 'status'], { platform: 'win32' })
    expect(alreadyHasQuote.filter((item) => item === 'core.quotePath=false')).toHaveLength(1)
  })
})
