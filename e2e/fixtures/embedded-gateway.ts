import { expect, type Locator, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer as createPortProbe } from 'node:net'
import { join, resolve } from 'node:path'

export const root = resolve(__dirname, '../..')
export const entry = resolve(process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'))
export const engine = resolve(process.env.AETHER_E2E_ENGINE_ENTRY || join(root, '../ai-agent-engine/dist/main.js'))
export type SavedModel = { id: string; gatewayId: string; gatewayKey: string; provider: string; modelId: string; baseUrl: string }

export async function gatewayModels(page: Page): Promise<SavedModel[]> {
  return page.evaluate(async () => {
    const result = await window.aether.engine.request<SavedModel[]>({ method: 'GET', path: '/model-gateways/models', expectedEngine: await window.aether.engine.getSnapshot() })
    if (!result.ok || !Array.isArray(result.data)) throw new Error(`Cannot read the isolated engine's gateway models: ${result.code}`)
    return result.data
  })
}

export async function filePicker(page: Page, trigger: Locator) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 6000 }), trigger.click()])
  expect(chooser.isMultiple()).toBe(false)
  return chooser
}

export async function settingsPage(page: Page): Promise<Locator> {
  await page.locator('.work-sidebar').getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('tab', { name: '模型', exact: true }).click()
  return settings
}

async function preferredPort(): Promise<number> {
  const probe = createPortProbe()
  await new Promise<void>((done, fail) => probe.once('error', fail).listen(0, '127.0.0.1', done))
  const address = probe.address()
  await new Promise<void>((done, fail) => probe.close(err => err ? fail(err) : done()))
  if (!address || typeof address === 'string') throw new Error('No fixture port assigned')
  return address.port
}

export async function initializeProfile(fixture: string): Promise<void> {
  for (const directory of ['profile', 'workspace', 'skills', 'tmp', 'home/roaming', 'home/local', 'home/managed', 'global/state']) {
    mkdirSync(join(fixture, directory), { recursive: true })
  }
  writeFileSync(join(fixture, 'profile/settings.json'), JSON.stringify({ engineMode: 'embedded', autoStartEngine: true, preferredPort: await preferredPort(),
    lastSessionId: '', lastFolder: join(fixture, 'workspace'), lastModelId: '', thinkingMode: 'off', appearance: 'light' }))
}

export const associatedDb = (fixture: string) => join(fixture, 'global', 'state', 'associations.db')

export function isolatedEnv(fixture: string, backend: 'file' | 'sqlite'): Record<string, string> {
  // Pass OS essentials, not developer account, proxy, remote-engine or LLM credentials.
  const os = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] =>
    pair[1] !== undefined && /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PROGRAMFILES(?:\(X86\))?|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL|TZ)$/i.test(pair[0])))
  const home = join(fixture, 'home'), tmp = join(fixture, 'tmp')
  return { ...os, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), PROGRAMDATA: join(home, 'managed'),
    TMP: tmp, TEMP: tmp, TMPDIR: tmp, AETHER_IDE_ENGINE_ENTRY: engine, AETHER_GLOBAL_DIR: join(fixture, 'global'),
    WORKSPACE_ROOT: join(fixture, 'workspace'), SKILLS_ROOT: join(fixture, 'skills'), MCP_CONFIG_PATH: join(fixture, 'mcp.json'),
    MEMORY_DB_PATH: join(fixture, 'global', 'state', 'memory.db'), AETHER_MODEL_STORE: backend, AETHER_RUNTIME_PROFILE: 'cli-lite',
    AETHER_ASSOCIATED_DB: associatedDb(fixture), ...(backend === 'sqlite' ? { AETHER_SQLITE_MODE: 'file', AETHER_SQLITE_SCHEMA: 'full' } : {}),
    AUTH_ENABLED: 'false', ENABLE_LONG_TERM_MEMORY: 'false', OSM_MODE: 'off', LOG_LEVEL: 'warn', QA_LOG_ENABLED: 'false', NO_PROXY: '127.0.0.1,localhost' }
}
