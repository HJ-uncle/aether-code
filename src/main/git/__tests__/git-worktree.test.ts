import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowRoot, assertAllowed } from '../../fs/file-service'

vi.mock('../assets/repository-supervisor.exe?asset&asarUnpack', () => ({
  default: path.resolve(__dirname, '../assets/repository-supervisor.exe')
}))
import {
  resolveDotGitDirs,
  shouldIgnoreDotGitChange,
  startDotGitWatch,
  stopDotGitWatch
} from '../git-dotgit-watcher'
import { resolveGitExecutable } from '../git-resolver'
import {
  addWorktree,
  deriveDefaultWorktreePath,
  listWorktrees,
  lockWorktree,
  parseWorktreePorcelain,
  pruneWorktrees,
  removeWorktree,
  unlockWorktree,
  validateWorktreeTargetPath
} from '../git-worktree'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync(resolveGitExecutable(), args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true
  })
}

function initTempRepo(baseDir: string, name = 'repo'): string {
  const repoDir = path.join(baseDir, name)
  fs.mkdirSync(repoDir, { recursive: true })
  runGitSync(repoDir, ['init', '-b', 'main'])
  runGitSync(repoDir, ['config', 'user.email', 'test@aether.local'])
  runGitSync(repoDir, ['config', 'user.name', 'Aether Test'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8')
  runGitSync(repoDir, ['add', '.'])
  runGitSync(repoDir, ['commit', '-m', 'init'])
  allowRoot(repoDir)
  return repoDir
}

afterEach(() => {
  stopDotGitWatch('test-sub')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 临时目录清理容错
    }
  }
})

describe('parseWorktreePorcelain', () => {
  it('解析 -z NUL 分隔输出（含空格与中文路径、detached、locked、prunable）', () => {
    const mainPath = path.resolve('/tmp/主仓库 repo')
    const featPath = path.resolve('/tmp/.worktrees/主仓库-feat 中文')
    const deadPath = path.resolve('/tmp/.worktrees/gone')
    const raw = [
      `worktree ${mainPath}`,
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      `worktree ${featPath}`,
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      'locked 正在并行评审',
      '',
      `worktree ${deadPath}`,
      'HEAD 3333333333333333333333333333333333333333',
      'branch refs/heads/stale',
      'prunable gitdir file points to non-existent location',
      ''
    ].join('\0')

    const list = parseWorktreePorcelain(raw, { nulDelimited: true, currentRoot: featPath })
    expect(list).toHaveLength(3)
    expect(list[0]).toMatchObject({
      path: mainPath,
      branch: 'main',
      branchRef: 'refs/heads/main',
      isMain: true,
      isCurrent: false,
      locked: false,
      prunable: false
    })
    expect(list[1]).toMatchObject({
      path: featPath,
      detached: true,
      isMain: false,
      isCurrent: true,
      locked: true,
      lockReason: '正在并行评审'
    })
    expect(list[2]).toMatchObject({
      path: deadPath,
      branch: 'stale',
      prunable: true,
      pruneReason: 'gitdir file points to non-existent location'
    })
  })

  it('兼容标准换行分隔输出与 bare 仓库标记', () => {
    const barePath = path.resolve('/tmp/bare.git')
    const raw = `worktree ${barePath}\nbare\n\n`
    const list = parseWorktreePorcelain(raw, { nulDelimited: false })
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ path: barePath, bare: true, isMain: true, head: '' })
  })
})

describe('worktree 路径推导与安全校验', () => {
  it('在兄弟 .worktrees 目录生成唯一安全路径', () => {
    const sandbox = makeTempDir('aether-wt-path-')
    const repo = path.join(sandbox, 'my-app')
    fs.mkdirSync(repo, { recursive: true })

    const first = deriveDefaultWorktreePath(repo, 'feat/中文 分支')
    expect(first).toBe(path.join(sandbox, '.worktrees', 'my-app-feat-中文-分支'))

    fs.mkdirSync(first, { recursive: true })
    const second = deriveDefaultWorktreePath(repo, 'feat/中文 分支')
    expect(second).toBe(path.join(sandbox, '.worktrees', 'my-app-feat-中文-分支-2'))
  })

  it('拒绝相对路径、.git 内部路径及非空目标目录', () => {
    const sandbox = makeTempDir('aether-wt-val-')
    const repo = path.join(sandbox, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    const nonEmpty = path.join(sandbox, 'non-empty')
    fs.mkdirSync(nonEmpty, { recursive: true })
    fs.writeFileSync(path.join(nonEmpty, 'a.txt'), 'x', 'utf8')

    expect(() => validateWorktreeTargetPath(repo, 'relative/dir')).toThrow(/绝对路径/)
    expect(() => validateWorktreeTargetPath(repo, path.join(repo, '.git', 'inside'))).toThrow(/\.git/)
    expect(() => validateWorktreeTargetPath(repo, nonEmpty)).toThrow(/非空/)
  })
})

describe('git worktree 真实端到端生命周期', () => {
  it('覆盖 list / add / lock / unlock / remove / prune 与工作区白名单注册', async () => {
    const sandbox = makeTempDir('aether-wt-e2e-')
    const mainRepo = initTempRepo(sandbox, 'alpha')

    // 1. 初始列表仅含主工作树
    const initial = await listWorktrees(mainRepo)
    expect(initial.success).toBe(true)
    expect(initial.worktrees).toHaveLength(1)
    expect(initial.worktrees![0]).toMatchObject({ branch: 'main', isMain: true, isCurrent: true })

    // 2. 创建并行工作树（自动推导路径 + 新建分支 + 自动 allowRoot）
    const added = await addWorktree(mainRepo, { branch: 'feat/parallel-1', createBranch: true })
    expect(added.success).toBe(true)
    expect(added.path).toBeTruthy()
    expect(added.worktree).toMatchObject({ branch: 'feat/parallel-1', isMain: false })
    expect(fs.existsSync(path.join(added.path!, 'README.md'))).toBe(true)
    // 验证目标目录已被自动加入工作区白名单
    expect(() => assertAllowed(added.path!)).not.toThrow()

    // 3. 在 linked worktree 视角调用 listWorktrees，准确区分 isCurrent 与 isMain
    const fromLinked = await listWorktrees(added.path!)
    expect(fromLinked.success).toBe(true)
    expect(fromLinked.worktrees).toHaveLength(2)
    expect(fromLinked.worktrees!.find((w) => w.isMain)?.isCurrent).toBe(false)
    expect(fromLinked.worktrees!.find((w) => w.branch === 'feat/parallel-1')?.isCurrent).toBe(true)

    // 4. 重复检出同一分支返回中文友好错误
    const dup = await addWorktree(mainRepo, { branch: 'feat/parallel-1' })
    expect(dup.success).toBe(false)
    expect(dup.error).toMatch(/已被另一个工作树检出/)

    // 5. 禁止移除主工作树或当前工作树
    const rmMain = await removeWorktree(added.path!, mainRepo)
    expect(rmMain.success).toBe(false)
    expect(rmMain.error).toMatch(/主工作树不能被移除/)

    const rmCurrent = await removeWorktree(added.path!, added.path!)
    expect(rmCurrent.success).toBe(false)
    expect(rmCurrent.error).toMatch(/当前正在使用的工作树/)

    // 6. 锁定后禁止移除，解锁后成功移除
    const locked = await lockWorktree(mainRepo, added.path!, 'CI 占用')
    expect(locked.success).toBe(true)

    const afterLock = await listWorktrees(mainRepo)
    expect(afterLock.worktrees!.find((w) => w.branch === 'feat/parallel-1')).toMatchObject({
      locked: true,
      lockReason: 'CI 占用'
    })

    const rmLocked = await removeWorktree(mainRepo, added.path!)
    expect(rmLocked.success).toBe(false)
    expect(rmLocked.error).toMatch(/锁定状态/)

    const unlocked = await unlockWorktree(mainRepo, added.path!)
    expect(unlocked.success).toBe(true)

    const removed = await removeWorktree(mainRepo, added.path!)
    expect(removed.success).toBe(true)
    expect(fs.existsSync(added.path!)).toBe(false)

    // 7. 外部删目录后产生 prunable 记录，经 pruneWorktrees 清理
    const added2 = await addWorktree(mainRepo, { branch: 'feat/prune-me', createBranch: true })
    expect(added2.success).toBe(true)
    fs.rmSync(added2.path!, { recursive: true, force: true })

    const beforePrune = await listWorktrees(mainRepo)
    expect(beforePrune.worktrees!.some((w) => w.branch === 'feat/prune-me' && w.prunable)).toBe(true)

    const pruned = await pruneWorktrees(mainRepo)
    expect(pruned.success).toBe(true)

    const afterPrune = await listWorktrees(mainRepo)
    expect(afterPrune.worktrees).toHaveLength(1)
  })
})

describe('git-dotgit-watcher linked worktree 监听与审计过滤', () => {
  it('过滤 Aether 租约审计文件与锁文件，但保留 HEAD / refs / packed-refs', () => {
    expect(shouldIgnoreDotGitChange('.aether-operation.lock')).toBe(true)
    expect(shouldIgnoreDotGitChange('.aether-operation.lock.audit.jsonl')).toBe(true)
    expect(shouldIgnoreDotGitChange('.aether-operation.lock.recovery.json')).toBe(true)
    expect(shouldIgnoreDotGitChange('index.lock')).toBe(true)
    expect(shouldIgnoreDotGitChange('logs/HEAD')).toBe(true)
    expect(shouldIgnoreDotGitChange('objects/aa/bb')).toBe(true)

    expect(shouldIgnoreDotGitChange('HEAD')).toBe(false)
    expect(shouldIgnoreDotGitChange('packed-refs')).toBe(false)
    expect(shouldIgnoreDotGitChange('refs/heads/main')).toBe(false)
  })

  it('在真实 linked worktree 上同时识别 gitDir 与 commonDir 并监听共享 refs 变更', async () => {
    const sandbox = makeTempDir('aether-wt-watch-')
    const mainRepo = initTempRepo(sandbox, 'watch-repo')
    const added = await addWorktree(mainRepo, { branch: 'feat/watch', createBranch: true })
    expect(added.success).toBe(true)

    const dirs = resolveDotGitDirs(added.path!)
    expect(dirs).not.toBeNull()
    expect(dirs!.gitDir).not.toBe(dirs!.commonDir)
    expect(path.basename(dirs!.commonDir)).toBe('.git')

    let hits = 0
    const started = startDotGitWatch(
      added.path!,
      'test-sub',
      () => {
        hits += 1
      },
      40
    )
    expect(started).toBe(true)

    // 写入 Aether 租约审计文件到 commonDir：必须被静默过滤
    fs.writeFileSync(path.join(dirs!.commonDir, '.aether-operation.lock.audit.jsonl'), '{}\n', 'utf8')
    await new Promise((r) => setTimeout(r, 140))
    expect(hits).toBe(0)

    // 变更 commonDir 下的 refs/heads：linked worktree 监听必须收到通知
    fs.writeFileSync(path.join(dirs!.commonDir, 'refs', 'heads', 'probe-ref'), '0'.repeat(40) + '\n', 'utf8')
    await new Promise((r) => setTimeout(r, 200))
    expect(hits).toBeGreaterThanOrEqual(1)

    stopDotGitWatch('test-sub', added.path!)
  })
})
