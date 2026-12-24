/**
 * Pure Node workspace search & replace-preview runner (zero `electron` imports).
 * Shared between the background utilityProcess and the main-process fallback path
 * in `src/main/search/search-service.ts`.
 */
import { execFile, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path, { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  FilesExclude,
  ReplacePreviewFile,
  ReplacePreviewLine,
  ReplacePreviewOutcome,
  SearchHit,
  SearchOptions,
  SearchOutcome
} from '../../shared/ipc'
import {
  compileSearchExclude,
  isSearchExcluded,
  toGitPathspec,
  toRipgrepGlobs
} from '../search/exclude'
import { hardenGitArgs } from '../git/git-security'
import type { SerializedSearchTools } from './protocol'

const SKIP_DIRS = new Set(['.git'])
const MAX_FILE_BYTES = 512 * 1024
const MAX_HITS = 500
const MAX_LINE_CHARS = 240
const MAX_PREVIEW_ROWS = 500

export const EMPTY_SEARCH_OPTIONS: SearchOptions = {
  caseSensitive: false,
  wholeWord: false,
  useRegex: false,
  include: '',
  exclude: ''
}

export interface SearchToolResolver {
  resolveRg?: () => { path: string; supportsPcre2: boolean; env: NodeJS.ProcessEnv } | null
  resolveGit?: () => { path: string; env: NodeJS.ProcessEnv } | null
  assertFilePath?: (fullPath: string) => string
}

function normalizeForComparison(value: string): string {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(normalizeForComparison(rootPath), normalizeForComparison(candidatePath))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Guard file reads inside the utilityProcess so relative paths or symlinks
 * cannot escape the root directory already authorized by main's `assertAllowed`.
 */
export function createRootScopedPathGuard(safeRoot: string): (fullPath: string) => string {
  const resolvedRoot = resolve(safeRoot)
  let realRoot = resolvedRoot
  try {
    realRoot = realpathSync(resolvedRoot)
  } catch {
    realRoot = resolvedRoot
  }
  return (fullPath: string): string => {
    const candidate = resolve(fullPath)
    if (!isWithinRoot(resolvedRoot, candidate)) {
      throw new Error(`Search path escapes authorized workspace root: ${candidate}`)
    }
    const realCandidate = realpathSync(candidate)
    if (!isWithinRoot(realRoot, realCandidate)) {
      throw new Error(`Search symlink escapes authorized workspace root: ${candidate}`)
    }
    return realCandidate
  }
}

export function createStaticSearchToolResolver(
  safeRoot: string,
  tools: SerializedSearchTools
): SearchToolResolver {
  const guard = createRootScopedPathGuard(safeRoot)
  return {
    resolveRg: () => tools.rg ?? null,
    resolveGit: () => tools.git ?? null,
    assertFilePath: guard
  }
}

export function buildSearchRegExp(query: string, options: SearchOptions, global: boolean): RegExp | null {
  const source = options.useRegex ? query : escapeRegExp(query)
  const wrapped = options.wholeWord ? `\\b(?:${source})\\b` : source
  try {
    return new RegExp(wrapped, `${options.caseSensitive ? '' : 'i'}${global ? 'g' : ''}`)
  } catch {
    return null
  }
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function escapeReplacement(text: string): string {
  return text.replaceAll('$', '$$')
}

function splitGlobs(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function toGitIncludePathspec(pattern: string): string | null {
  const trimmed = pattern.trim()
  if (!trimmed) return null
  if (trimmed.startsWith(':(')) return `:(glob)${trimmed}`
  if (trimmed.startsWith('/')) return null
  return `:(glob)${trimmed.includes('/') ? trimmed : `**/${trimmed}`}`
}

const execFileAsync = promisify(execFile)
const GIT_TOPLEVEL_CACHE_TTL_MS = 30_000
const GIT_TOPLEVEL_CACHE_MAX_ENTRIES = 64
const gitToplevelCache = new Map<string, { isRepoRoot: boolean; expiresAt: number }>()

function needsPcre2(query: string): boolean {
  return /\(\?(?:<?[=!])|\\(?:[1-9]|k<)/.test(query)
}

function toRipgrepIncludeGlobs(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const normalized = trimmed.replace(/\/\*\*$/, '').replace(/\/+$/, '')
  if (!normalized || normalized.startsWith('/')) return []
  if (normalized.includes('/')) {
    return [normalized, `${normalized}/**`]
  }
  return [normalized, `${normalized}/**`, `**/${normalized}/**`]
}

function toRipgrepExcludeGlobsFromBox(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const normalized = trimmed.replace(/\/\*\*$/, '').replace(/\/+$/, '')
  if (!normalized || normalized.startsWith('/')) return []
  if (normalized.includes('/')) {
    return [`!${normalized}`, `!${normalized}/**`]
  }
  return [`!${normalized}`, `!${normalized}/**`, `!**/${normalized}/**`]
}

function utf8ByteOffsetToUtf16Index(lineBuffer: Buffer, byteOffset: number): number {
  const clamped = Math.max(0, Math.min(byteOffset, lineBuffer.length))
  return lineBuffer.subarray(0, clamped).toString('utf8').length
}

function slicePreviewLine(rawLine: string, matchStart: number): string {
  if (rawLine.length <= MAX_LINE_CHARS) return rawLine
  if (matchStart < MAX_LINE_CHARS - 20) return rawLine.slice(0, MAX_LINE_CHARS)
  const start = Math.max(0, Math.min(matchStart - 40, rawLine.length - MAX_LINE_CHARS))
  return rawLine.slice(start, start + MAX_LINE_CHARS)
}

function decodeRgFieldText(field: { text?: string; bytes?: string } | undefined): string | null {
  if (!field) return null
  if (typeof field.text === 'string') return field.text
  if (typeof field.bytes === 'string') return Buffer.from(field.bytes, 'base64').toString('utf8')
  return null
}

function decodeRgLineBuffer(field: { text?: string; bytes?: string } | undefined): {
  rawLine: string
  lineBuffer: Buffer
} | null {
  if (!field) return null
  if (typeof field.text === 'string') {
    const rawLine = field.text.replace(/\r?\n$/, '')
    return { rawLine, lineBuffer: Buffer.from(rawLine, 'utf8') }
  }
  if (typeof field.bytes === 'string') {
    let buf = Buffer.from(field.bytes, 'base64')
    if (buf.length > 0 && buf[buf.length - 1] === 0x0a) buf = buf.subarray(0, buf.length - 1)
    if (buf.length > 0 && buf[buf.length - 1] === 0x0d) buf = buf.subarray(0, buf.length - 1)
    return { rawLine: buf.toString('utf8'), lineBuffer: buf }
  }
  return null
}

function parseRgMatchHit(jsonLine: string): SearchHit | null {
  let msg: {
    type?: string
    data?: {
      path?: { text?: string; bytes?: string }
      lines?: { text?: string; bytes?: string }
      line_number?: number
      submatches?: Array<{ start?: number; end?: number }>
    }
  }
  try {
    msg = JSON.parse(jsonLine)
  } catch {
    return null
  }
  if (msg?.type !== 'match' || !msg.data) return null

  const rawPath = decodeRgFieldText(msg.data.path)
  const lineNumber = msg.data.line_number
  const decodedLine = decodeRgLineBuffer(msg.data.lines)
  if (
    !rawPath ||
    typeof lineNumber !== 'number' ||
    !Number.isInteger(lineNumber) ||
    lineNumber < 1 ||
    !decodedLine
  ) {
    return null
  }

  const relPath = rawPath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!relPath) return null

  const firstSubmatch = Array.isArray(msg.data.submatches) ? msg.data.submatches[0] : undefined
  if (
    firstSubmatch &&
    typeof firstSubmatch.start === 'number' &&
    typeof firstSubmatch.end === 'number' &&
    firstSubmatch.end >= firstSubmatch.start
  ) {
    const startUtf16 = utf8ByteOffsetToUtf16Index(decodedLine.lineBuffer, firstSubmatch.start)
    const endUtf16 = utf8ByteOffsetToUtf16Index(decodedLine.lineBuffer, firstSubmatch.end)
    return {
      path: relPath,
      line: lineNumber,
      text: slicePreviewLine(decodedLine.rawLine, startUtf16),
      column: startUtf16 + 1,
      length: Math.max(0, endUtf16 - startUtf16)
    }
  }

  return {
    path: relPath,
    line: lineNumber,
    text: decodedLine.rawLine.slice(0, MAX_LINE_CHARS)
  }
}

async function rgSearch(
  root: string,
  query: string,
  options: SearchOptions,
  excludes: FilesExclude,
  resolver: SearchToolResolver
): Promise<SearchOutcome> {
  const rg = resolver.resolveRg?.() ?? null
  if (!rg) {
    throw new Error('ripgrep executable is not available')
  }

  const usePcre2 = options.useRegex && needsPcre2(query)
  if (usePcre2 && !rg.supportsPcre2) {
    throw new Error('ripgrep binary does not support PCRE2 for lookaround/backreference regex')
  }

  const args: string[] = [
    '--json',
    '--no-ignore',
    '--hidden',
    '--max-filesize',
    `${MAX_FILE_BYTES}`,
    '--glob',
    '!.git',
    '--glob',
    '!.git/**'
  ]

  if (options.useRegex) {
    if (usePcre2) args.push('--pcre2')
  } else {
    args.push('--fixed-strings')
  }
  args.push(options.caseSensitive ? '--case-sensitive' : '--ignore-case')
  if (options.wholeWord) args.push('--word-regexp')

  for (const glob of toRipgrepGlobs(excludes)) {
    args.push('--glob', glob)
  }

  for (const raw of splitGlobs(options.include)) {
    for (const glob of toRipgrepIncludeGlobs(raw)) {
      args.push('--glob', glob)
    }
  }

  for (const raw of splitGlobs(options.exclude)) {
    for (const glob of toRipgrepExcludeGlobsFromBox(raw)) {
      args.push('--glob', glob)
    }
  }

  args.push('--regexp', query, '--', '.')

  return new Promise<SearchOutcome>((resolvePromise, rejectPromise) => {
    const child = spawn(rg.path, args, {
      cwd: root,
      env: rg.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const hits: SearchHit[] = []
    let remainder = ''
    let stderrText = ''
    let truncated = false
    let stoppedEarly = false
    let settled = false

    const consumeLine = (line: string): void => {
      if (!line || stoppedEarly) return
      const hit = parseRgMatchHit(line)
      if (!hit) return
      if (hits.length >= MAX_HITS) {
        truncated = true
        stoppedEarly = true
        child.kill()
        return
      }
      hits.push(hit)
      if (hits.length >= MAX_HITS) {
        truncated = true
        stoppedEarly = true
        child.kill()
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stoppedEarly) return
      remainder += chunk
      let newlineIdx = remainder.indexOf('\n')
      while (newlineIdx !== -1 && !stoppedEarly) {
        const line = remainder.slice(0, newlineIdx).replace(/\r$/, '')
        remainder = remainder.slice(newlineIdx + 1)
        consumeLine(line)
        newlineIdx = remainder.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length < 2048) stderrText += chunk
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      if (stoppedEarly) {
        resolvePromise({ hits, truncated: true, strategy: 'rg' })
      } else {
        rejectPromise(error)
      }
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (!stoppedEarly && remainder) {
        consumeLine(remainder)
        remainder = ''
      }
      if (stoppedEarly) {
        resolvePromise({ hits, truncated: true, strategy: 'rg' })
        return
      }
      if (code === 0) {
        resolvePromise({ hits, truncated, strategy: 'rg' })
        return
      }
      if (code === 1) {
        resolvePromise({ hits: [], truncated: false, strategy: 'rg' })
        return
      }
      rejectPromise(new Error(`ripgrep exited with code ${code}: ${stderrText.trim()}`))
    })
  })
}

function normalizeRootPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function isGitRepositoryRoot(
  root: string,
  git: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  const cacheKey = normalizeRootPath(root)
  const now = Date.now()
  const cached = gitToplevelCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.isRepoRoot

  let isRepoRoot = false
  try {
    const { stdout } = await execFileAsync(git, hardenGitArgs(['rev-parse', '--show-toplevel'], { allowHooks: false }), {
      cwd: root,
      env,
      windowsHide: true
    })
    isRepoRoot = normalizeRootPath(stdout.trim()) === cacheKey
  } catch {
    isRepoRoot = false
  }

  if (gitToplevelCache.size >= GIT_TOPLEVEL_CACHE_MAX_ENTRIES) {
    const oldestKey = gitToplevelCache.keys().next().value
    if (oldestKey !== undefined) gitToplevelCache.delete(oldestKey)
  }
  gitToplevelCache.set(cacheKey, { isRepoRoot, expiresAt: now + GIT_TOPLEVEL_CACHE_TTL_MS })
  return isRepoRoot
}

async function gitGrep(
  root: string,
  query: string,
  options: SearchOptions,
  excludes: FilesExclude,
  resolver: SearchToolResolver
): Promise<SearchOutcome> {
  const gitInfo = resolver.resolveGit?.() ?? null
  if (!gitInfo) {
    throw new Error('git executable is not available')
  }
  const { path: git, env } = gitInfo
  if (!(await isGitRepositoryRoot(root, git, env))) {
    throw new Error('selected search root is not a repository root')
  }
  return new Promise((resolvePromise, rejectPromise) => {
    if (options.useRegex && /\\(?:d|D|w|W|s|S|b|B|p\{)/.test(query)) {
      rejectPromise(new Error('regex requires JavaScript semantics'))
      return
    }
    const args = hardenGitArgs([
      'grep',
      '-n',
      '-I',
      '--untracked',
      options.useRegex ? '-E' : '-F'
    ], { allowHooks: false })
    if (!options.caseSensitive) args.push('-i')
    if (options.wholeWord) args.push('-w')
    const includes = splitGlobs(options.include)
    if (includes.length > 0) args.push('--no-exclude-standard')
    args.push('-e', query, '--')

    const excludesFromBox = splitGlobs(options.exclude)
    const includePathspecs = includes
      .map(toGitIncludePathspec)
      .filter((pattern): pattern is string => pattern !== null)
    if (includePathspecs.length > 0) args.push(...includePathspecs)
    else args.push('.')
    for (const pattern of excludesFromBox) {
      args.push(`:(exclude,glob)${pattern}`)
    }
    for (const [pattern, on] of Object.entries(excludes)) {
      if (!on) continue
      args.push(...toGitPathspec(pattern))
    }

    execFile(
      git,
      args,
      { cwd: root, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error && error.code !== 1) {
          rejectPromise(error)
          return
        }
        const hits: SearchHit[] = []
        for (const row of stdout.split('\n')) {
          if (row.length === 0) continue
          const first = row.indexOf(':')
          const second = row.indexOf(':', first + 1)
          if (first < 0 || second < 0) continue
          const line = Number(row.slice(first + 1, second))
          if (!Number.isInteger(line)) continue
          hits.push({
            path: row.slice(0, first).replaceAll('\\', '/'),
            line,
            text: row.slice(second + 1, second + 1 + MAX_LINE_CHARS)
          })
          if (hits.length >= MAX_HITS) break
        }
        resolvePromise({ hits, truncated: hits.length >= MAX_HITS, strategy: 'git' })
      }
    )
  })
}

function globToRegExp(glob: string): RegExp {
  const deep = !glob.includes('/')
  let source = ''
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]
    if (char === '*') {
      if (glob[i + 1] === '*') {
        source += glob[i + 2] === '/' ? (i === 0 ? '(?:.*/)?' : '.*') : '.*'
        i += glob[i + 2] === '/' ? 2 : 1
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(char)
    }
  }
  return new RegExp(deep ? `^(?:.*/)?${source}$` : `^${source}$`)
}

interface PathFilter {
  raw: string
  regex: RegExp
}

function compileFilters(value: string): PathFilter[] {
  return splitGlobs(value).map((raw) => ({ raw, regex: globToRegExp(raw) }))
}

function pathMatches(rel: string, filters: PathFilter[]): boolean {
  return filters.some(
    ({ raw, regex }) => rel === raw || rel.startsWith(`${raw}/`) || regex.test(rel)
  )
}

async function walkScan(
  root: string,
  query: string,
  options: SearchOptions,
  excludes: FilesExclude,
  resolver: SearchToolResolver
): Promise<SearchOutcome> {
  const regex = buildSearchRegExp(query, options, false)
  if (!regex) {
    return { hits: [], truncated: false, strategy: 'scan', error: '正则表达式无效' }
  }
  const assertPath = resolver.assertFilePath ?? createRootScopedPathGuard(root)
  const includes = compileFilters(options.include)
  const boxExcludes = compileFilters(options.exclude)
  const ruleExcludes = compileSearchExclude(excludes)
  const hits: SearchHit[] = []

  const scanDir = async (relativeDir: string): Promise<void> => {
    if (hits.length >= MAX_HITS) return
    const entries = await readdir(join(root, relativeDir || '.'), { withFileTypes: true })
    for (const entry of entries) {
      if (hits.length >= MAX_HITS) return
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      if (isSearchExcluded(ruleExcludes, rel, entry.name)) continue
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await scanDir(rel)
        continue
      }
      if (!entry.isFile()) continue
      if (includes.length > 0 && !pathMatches(rel, includes)) continue
      if (boxExcludes.length > 0 && pathMatches(rel, boxExcludes)) continue

      let content: string
      try {
        const buffer = await readFile(assertPath(join(root, rel)))
        if (buffer.length > MAX_FILE_BYTES || buffer.includes(0)) continue
        content = buffer.toString('utf8')
      } catch {
        continue
      }
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        regex.lastIndex = 0
        if (regex.test(lines[i])) {
          hits.push({ path: rel, line: i + 1, text: lines[i].slice(0, MAX_LINE_CHARS) })
          if (hits.length >= MAX_HITS) return
        }
      }
    }
  }

  await scanDir('')
  return { hits, truncated: hits.length >= MAX_HITS, strategy: 'scan' }
}

export function runWorkspaceSearch(
  safeRoot: string,
  query: string,
  options: SearchOptions = EMPTY_SEARCH_OPTIONS,
  excludes: FilesExclude = {},
  resolver: SearchToolResolver = {}
): Promise<SearchOutcome> {
  const trimmed = query.trim()
  if (!trimmed) return Promise.resolve({ hits: [], truncated: false, strategy: 'rg' })

  if (!buildSearchRegExp(trimmed, options, false)) {
    return Promise.resolve({ hits: [], truncated: false, strategy: 'scan', error: '正则表达式无效' })
  }

  return rgSearch(safeRoot, trimmed, options, excludes, resolver).catch(() =>
    gitGrep(safeRoot, trimmed, options, excludes, resolver).catch(() =>
      walkScan(safeRoot, trimmed, options, excludes, resolver)
    )
  )
}

export async function runReplacePreview(
  safeRoot: string,
  query: string,
  options: SearchOptions,
  replaceText: string,
  excludes: FilesExclude = {},
  resolver: SearchToolResolver = {}
): Promise<ReplacePreviewOutcome> {
  const trimmed = query.trim()
  if (!trimmed) return { files: [], total: 0, truncated: false }

  const regex = buildSearchRegExp(trimmed, options, true)
  if (!regex) return { files: [], total: 0, truncated: false, error: '正则表达式无效' }

  const outcome = await runWorkspaceSearch(safeRoot, trimmed, options, excludes, resolver)
  if (outcome.error) return { files: [], total: 0, truncated: false, error: outcome.error }

  const assertPath = resolver.assertFilePath ?? createRootScopedPathGuard(safeRoot)
  const replacement = options.useRegex ? replaceText : escapeReplacement(replaceText)
  const files: ReplacePreviewFile[] = []
  let total = 0
  let rows = 0
  let truncated = false

  for (const rel of new Set(outcome.hits.map((hit) => hit.path))) {
    let content: string
    try {
      const buffer = await readFile(assertPath(join(safeRoot, rel)))
      if (buffer.length > MAX_FILE_BYTES || buffer.includes(0)) continue
      content = buffer.toString('utf8')
    } catch {
      continue
    }

    const lines: ReplacePreviewLine[] = []
    const split = content.split('\n')
    for (let i = 0; i < split.length; i += 1) {
      const matches = split[i].match(regex)
      if (!matches) continue
      const after = split[i].replace(regex, replacement)
      if (after === split[i]) continue
      total += matches.length
      if (rows < MAX_PREVIEW_ROWS) {
        lines.push({
          line: i + 1,
          before: split[i],
          after
        })
        rows += 1
      } else {
        truncated = true
      }
    }
    if (lines.length > 0) files.push({ path: rel, lines })
  }

  return { files, total, truncated }
}
