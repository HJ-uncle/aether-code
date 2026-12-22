import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd()
  }
}))

import { allowRoot } from '../../fs/file-service'
import * as rgResolver from '../rg-resolver'
import { toRipgrepGlobs } from '../exclude'
import { searchWorkspace } from '../search-service'
import type { SearchOptions } from '@shared/ipc'

const BASE_OPTIONS: SearchOptions = {
  caseSensitive: false,
  wholeWord: false,
  useRegex: false,
  include: '',
  exclude: ''
}

describe('searchWorkspace with bundled ripgrep', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'aether-rg-search-'))
    allowRoot(root)
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    vi.restoreAllMocks()
    rgResolver.resetRipgrepResolverCache()
  })

  it('uses strategy "rg" in a non-git directory', async () => {
    const dir = mkdtempSync(join(root, 'non-git-'))
    writeFileSync(join(dir, 'hello.txt'), 'first line\nhello ripgrep world\n', 'utf8')

    const outcome = await searchWorkspace(dir, 'ripgrep', BASE_OPTIONS, {})
    expect(outcome.strategy).toBe('rg')
    expect(outcome.truncated).toBe(false)
    expect(outcome.hits).toHaveLength(1)
    expect(outcome.hits[0]).toMatchObject({
      path: 'hello.txt',
      line: 2,
      text: 'hello ripgrep world',
      column: 7,
      length: 7
    })
  })

  it('converts UTF-8 byte offsets accurately to UTF-16 column and length for CJK/emoji and truncates long lines', async () => {
    const dir = mkdtempSync(join(root, 'utf8-'))
    const cjkLine = '前缀中文：目标词_end'
    const emojiLine = '😀测试Target文本'
    const longPrefix = '中'.repeat(260)
    const longLine = `${longPrefix}LONG_NEEDLE_HERE${'文'.repeat(40)}`

    writeFileSync(join(dir, 'cjk.txt'), `${cjkLine}\n${emojiLine}\n${longLine}\n`, 'utf8')

    const cjkOutcome = await searchWorkspace(dir, '目标词', BASE_OPTIONS, {})
    expect(cjkOutcome.strategy).toBe('rg')
    expect(cjkOutcome.hits).toHaveLength(1)
    expect(cjkOutcome.hits[0]).toMatchObject({
      path: 'cjk.txt',
      line: 1,
      column: cjkLine.indexOf('目标词') + 1,
      length: '目标词'.length
    })

    const emojiOutcome = await searchWorkspace(dir, 'Target', BASE_OPTIONS, {})
    expect(emojiOutcome.strategy).toBe('rg')
    expect(emojiOutcome.hits).toHaveLength(1)
    expect(emojiOutcome.hits[0]).toMatchObject({
      path: 'cjk.txt',
      line: 2,
      // '😀' is 2 UTF-16 code units + 2 CJK chars = index 4 -> 1-based column 5
      column: emojiLine.indexOf('Target') + 1,
      length: 'Target'.length
    })

    const longOutcome = await searchWorkspace(dir, 'LONG_NEEDLE_HERE', BASE_OPTIONS, {})
    expect(longOutcome.strategy).toBe('rg')
    expect(longOutcome.hits).toHaveLength(1)
    expect(longOutcome.hits[0].text.length).toBeLessThanOrEqual(240)
    expect(longOutcome.hits[0].text).toContain('LONG_NEEDLE_HERE')
    expect(longOutcome.hits[0].column).toBe(longLine.indexOf('LONG_NEEDLE_HERE') + 1)
    expect(longOutcome.hits[0].length).toBe('LONG_NEEDLE_HERE'.length)
  })

  it('honors FilesExclude including false overrides and slashless nested directories', async () => {
    const dir = mkdtempSync(join(root, 'exclude-'))
    mkdirSync(join(dir, 'ignored_dir'), { recursive: true })
    mkdirSync(join(dir, 'nested', 'ignored_dir'), { recursive: true })
    mkdirSync(join(dir, 'kept_dir'), { recursive: true })

    writeFileSync(join(dir, 'ignored_dir', 'a.txt'), 'needle_exclude\n', 'utf8')
    writeFileSync(join(dir, 'nested', 'ignored_dir', 'b.txt'), 'needle_exclude\n', 'utf8')
    writeFileSync(join(dir, 'kept_dir', 'c.txt'), 'needle_exclude\n', 'utf8')
    writeFileSync(join(dir, 'root.txt'), 'needle_exclude\n', 'utf8')

    expect(toRipgrepGlobs({ ignored_dir: true, kept_dir: false })).toEqual([
      '!ignored_dir',
      '!ignored_dir/**',
      '!**/ignored_dir/**'
    ])

    const outcome = await searchWorkspace(dir, 'needle_exclude', BASE_OPTIONS, {
      ignored_dir: true,
      kept_dir: false
    })
    expect(outcome.strategy).toBe('rg')
    expect(outcome.hits.map((h) => h.path).sort()).toEqual(['kept_dir/c.txt', 'root.txt'])
  })

  it('does not fall back when ripgrep exits with code 1 (no matches)', async () => {
    const dir = mkdtempSync(join(root, 'no-match-'))
    writeFileSync(join(dir, 'sample.txt'), 'alpha beta gamma\n', 'utf8')

    const outcome = await searchWorkspace(dir, 'definitely_missing_token_xyz', BASE_OPTIONS, {})
    expect(outcome.strategy).toBe('rg')
    expect(outcome.hits).toEqual([])
    expect(outcome.truncated).toBe(false)
    expect(outcome.error).toBeUndefined()
  })

  it('supports lookbehind with --pcre2 via rg and falls back to scan when PCRE2 is unavailable', async () => {
    const dir = mkdtempSync(join(root, 'pcre2-'))
    writeFileSync(join(dir, 'lookbehind.txt'), 'prefix_MATCH\nother_MATCH\n', 'utf8')

    const resolved = rgResolver.resolveRipgrepExecutable()
    expect(resolved).not.toBeNull()

    const regexOptions: SearchOptions = {
      ...BASE_OPTIONS,
      useRegex: true
    }

    // With bundled ripgrep 15.1.0 (+pcre2), lookbehind succeeds on strategy 'rg'
    const rgOutcome = await searchWorkspace(dir, '(?<=prefix_)MATCH', regexOptions, {})
    if (resolved?.supportsPcre2) {
      expect(rgOutcome.strategy).toBe('rg')
    }
    expect(rgOutcome.hits).toHaveLength(1)
    expect(rgOutcome.hits[0].line).toBe(1)

    // When PCRE2 is reported unavailable, rgSearch throws and falls back to walkScan ('scan')
    vi.spyOn(rgResolver, 'resolveRipgrepExecutable').mockReturnValue({
      path: resolved!.path,
      supportsPcre2: false
    })
    const fallbackOutcome = await searchWorkspace(dir, '(?<=prefix_)MATCH', regexOptions, {})
    expect(fallbackOutcome.strategy).toBe('scan')
    expect(fallbackOutcome.hits).toHaveLength(1)
    expect(fallbackOutcome.hits[0].line).toBe(1)
  })

  it('stops early and marks truncated when reaching 500 hits', async () => {
    const dir = mkdtempSync(join(root, 'truncate-'))
    const lines = Array.from({ length: 650 }, (_, i) => `row_${i + 1} TRUNC_TARGET`).join('\n')
    writeFileSync(join(dir, 'many.txt'), lines + '\n', 'utf8')

    const outcome = await searchWorkspace(dir, 'TRUNC_TARGET', BASE_OPTIONS, {})
    expect(outcome.strategy).toBe('rg')
    expect(outcome.truncated).toBe(true)
    expect(outcome.hits).toHaveLength(500)
  })
})
