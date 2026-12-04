/** Acceptance helpers using only the disposable desktop's authorised engine and original image assets. */
import { expect, type Locator, type Page } from '@playwright/test'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EngineRequestInput } from '../../src/shared/ipc'
import type { FinalResult, FinalResultItem } from '../../src/shared/final-result'
import { digest } from './delegated-image-provider'
import { initializeProfile } from './embedded-gateway'
export async function api<T>(
  page: Page,
  path: string,
  method: EngineRequestInput['method'] = 'GET',
  body?: unknown
): Promise<T> {
  return page.evaluate(
    async (input) => {
      const result = await window.aether.engine.request<T>({
        ...input,
        expectedEngine: await window.aether.engine.getSnapshot()
      })
      if (!result.ok)
        throw Error(`Acceptance ${input.method} ${input.path}: ${result.code} ${result.message}`)
      return result.data as T
    },
    { path, method, body }
  )
}
export const inside = (parent: string, file: string): boolean => {
  const path = relative(parent, file)
  return Boolean(path) && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

/** The synthetic profile models an isolated desktop, not a login to Windows. Out-of-process IMEs
 * and machine-wide cache brokers must not initialise themselves in the disposable home and keep
 * shared locks after Electron exits. The browser, engine, DB, upload and renderer paths stay writable. */
export async function initializeImageProfile(fixture: string): Promise<void> {
  await initializeProfile(fixture)
  if (process.platform !== 'win32') return
  for (const unusedSystemRoot of [
    join(fixture, 'home', 'AppData', 'LocalLow'),
    join(fixture, 'home', 'managed', 'Microsoft', 'Windows', 'Caches'),
    // The desktop IME writes process-lifetime logs here, even after the isolated Electron exits.
    // Reserve just its log destination; the rest of this fixture's TEMP stays fully writable.
    join(fixture, 'tmp', 'LOG', 'APP')
  ]) {
    mkdirSync(dirname(unusedSystemRoot), { recursive: true })
    writeFileSync(unusedSystemRoot, '', { flag: 'wx' })
  }
}

export function removeFixture(fixture: string, fixtures: string): void {
  if (
    lstatSync(fixture).isSymbolicLink() ||
    dirname(realpathSync(fixture)) !== realpathSync(fixtures) ||
    !basename(fixture).startsWith('run-')
  )
    throw Error('Unexpected test profile path')
  rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}
export interface Snapshot {
  run?: { status: string; modelId?: string; actualModelId?: string; runId?: string }
  history: Array<{ metadata?: { finalResult?: FinalResult } }>
}
export const work = (p: Page): Locator => p.locator('.work-view')
const manifests = (s: Snapshot): FinalResult[] =>
  s.history.flatMap((m) => (m.metadata?.finalResult ? [m.metadata.finalResult] : []))
// A successful text-only answer is also a finalResult, with zero items. Count actual image publications.
export const imageResults = (state: Snapshot): FinalResult[] =>
  manifests(state).filter((result) => result.items.some((item) => item.kind === 'image'))
export const picker = (p: Page): Locator =>
  work(p).getByRole('button', { name: '使用的模型', exact: true })
export const input = (p: Page): Locator =>
  work(p).getByRole('textbox', { name: /^(继续对话|任务目标)$/ })
export const imageCard = (p: Page, item: FinalResultItem): Locator =>
  work(p)
    .getByRole('region', { name: '最终交付物', exact: true })
    .locator('figure[data-final-result-item=' + JSON.stringify(item.id) + ']')
export async function send(p: Page, text: string, initial = false): Promise<void> {
  await input(p).fill(text)
  const send = work(p).getByRole('button', { name: initial ? '开始任务' : '发送', exact: true })
  await expect(send).toBeEnabled()
  await send.click()
}
const snap = (p: Page, id: string): Promise<Snapshot> =>
  api(p, '/chat/snapshot?sessionId=' + encodeURIComponent(id))
export async function nextRun(
  p: Page,
  id: string,
  previous: string | undefined,
  issues: () => string[]
): Promise<Snapshot> {
  await expect
    .poll(
      async () => {
        const failures = issues()
        if (failures.length) throw Error(failures.join('; '))
        const run = (await snap(p, id)).run
        if (!run || run.runId === previous) return 'pending'
        if (['failed', 'waiting', 'cancelled'].includes(run.status))
          throw Error(`New Work run ${run.status}; inspect the failure screenshot`)
        return run.status
      },
      { timeout: 60_000, intervals: [150, 350, 750] }
    )
    .toBe('succeeded')
  return snap(p, id)
}
export async function decoded(image: Locator): Promise<{ size: number[]; pixel: number[] }> {
  return image.evaluate(async (el) => {
    if (!(el instanceof HTMLImageElement)) throw Error('No published original image')
    await el.decode()
    const c = document.createElement('canvas')
    c.width = el.naturalWidth
    c.height = el.naturalHeight
    const ctx = c.getContext('2d')
    if (!ctx) throw Error('No raster context')
    ctx.drawImage(el, 0, 0)
    return { size: [c.width, c.height], pixel: [...ctx.getImageData(1, 1, 1, 1).data] }
  })
}
export async function checkFile(
  p: Page,
  session: string,
  state: Snapshot,
  index: number,
  expected: Buffer,
  inputs: Buffer[],
  fixture: string
): Promise<FinalResult> {
  const results = manifests(state)
  expect(results).toHaveLength(index + 1)
  const result = results[index]
  expect(result.sessionId).toBe(session)
  expect(result.items).toHaveLength(1)
  const item = result.items[0]
  expect(item.kind).toBe('image')
  expect(item.mimeType).toBe('image/png')
  expect(item.sha256.replace(/^sha256:/, '')).toBe(digest(expected))
  expect(item.size).toBe(expected.length)
  const context = await api<{ workspaceRoot: string }>(
      p,
      '/workspace/current?sessionId=' + encodeURIComponent(session)
    ),
    workspace = realpathSync(context.workspaceRoot)
  const original = realpathSync(resolve(workspace, item.path))
  expect(inside(realpathSync(fixture), workspace)).toBe(true)
  expect(inside(workspace, original)).toBe(true)
  expect(readFileSync(original).equals(expected)).toBe(true)
  expect((result.imageInputs ?? []).map((ref) => ref.sha256.replace(/^sha256:/, ''))).toEqual(
    inputs.map(digest)
  )
  const card = imageCard(p, item)
  await expect(card).toHaveCount(1)
  await card.scrollIntoViewIfNeeded()
  await expect.poll(() => decoded(card.getByRole('img'))).toMatchObject({ size: [240, 160] })
  return result
}
