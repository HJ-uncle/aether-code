import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { attachBackgroundUtilityRuntime, type UtilityParentPort, type UtilityParentPortEvent } from '../../utility/background-utility'
import type { MainToUtilityMessage, UtilityToMainMessage } from '../../utility/protocol'
import { status as gitStatus } from '../git-service'
import { allowRoot } from '../../fs/file-service'

const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-git-two-phase-'))
  tempDirs.push(dir)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@aether.dev'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Aether Test'], { cwd: dir, stdio: 'ignore' })
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'line 1\n', 'utf8')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  // Modify tracked file & create an untracked file
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'line 1\nline 2\nline 3\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'new file\n', 'utf8')
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Git two-phase status refresh & utility read-only offload', () => {
  it('returns tracked changes fast in phase=tracked and full untracked + numstat in phase=complete', async () => {
    const repo = makeTempRepo()
    allowRoot(repo)

    const fast = await gitStatus(repo, { mode: 'tracked' })
    expect(fast.success).toBe(true)
    expect(fast.isRepo).toBe(true)
    expect(fast.phase).toBe('tracked')
    expect(fast.branchInfo?.branch).toBe('main')
    expect(fast.files?.map(f => f.path)).toEqual(['tracked.txt'])
    expect(fast.files?.[0]?.additions).toBe(0)

    const full = await gitStatus(repo, { mode: 'complete' })
    expect(full.success).toBe(true)
    expect(full.isRepo).toBe(true)
    expect(full.phase).toBe('complete')
    const byPath = new Map((full.files ?? []).map(f => [f.path, f]))
    expect(byPath.has('tracked.txt')).toBe(true)
    expect(byPath.has('untracked.txt')).toBe(true)
    expect(byPath.get('tracked.txt')?.additions).toBe(2)
  })

  it('executes git-exec requests off-thread inside background-utility runtime', async () => {
    const repo = makeTempRepo()
    const received: UtilityToMainMessage[] = []
    const listeners: Array<(ev: UtilityParentPortEvent) => void> = []
    const parentPort: UtilityParentPort = {
      postMessage(message) {
        received.push(message)
      },
      on(_event, listener) {
        listeners.push(listener)
      },
      removeListener(_event, listener) {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }
    const send = (data: MainToUtilityMessage): void => {
      for (const listener of [...listeners]) listener({ data })
    }

    const runtime = attachBackgroundUtilityRuntime(parentPort)
    try {
      send({
        type: 'git-exec',
        requestId: 'g1',
        file: 'git',
        args: ['-c', 'safe.bareRepository=explicit', 'rev-parse', '--is-inside-work-tree'],
        cwd: repo,
        env: { ...process.env } as Record<string, string>,
        timeoutMs: 10_000
      })
      const deadline = Date.now() + 5000
      let reply: Extract<UtilityToMainMessage, { type: 'git-exec-result' }> | undefined
      while (!reply && Date.now() < deadline) {
        reply = received.find(
          (m): m is Extract<UtilityToMainMessage, { type: 'git-exec-result' }> =>
            m.type === 'git-exec-result' && m.requestId === 'g1'
        )
        if (!reply) await new Promise(r => setTimeout(r, 20))
      }
      expect(reply?.error).toBeUndefined()
      expect(reply?.stdout?.trim()).toBe('true')
    } finally {
      runtime.dispose()
    }
  })
})
