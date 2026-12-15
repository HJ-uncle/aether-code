/** Covers Cron v2 once (运行一次) schedule contract, draft conversion, label formatting, and real built-engine HTTP E2E. */
import { expect, test } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CronCapabilities } from '../src/shared/automation'
import { isAutomationSchedule, validateAutomationCapabilities, validateAutomationJob, validateAutomationPreview } from '../src/renderer/src/features/automations/automation-response'
import { createAutomationDraft, draftErrors, scheduleFromDraft, scheduleLabel } from '../src/renderer/src/features/automations/automation-draft'

const capabilities: CronCapabilities = {
  version: 2,
  executionSupported: true,
  schedules: ['once', 'interval', 'calendar', 'legacy'],
  targets: ['session', 'standalone', 'workspace'],
  notificationPolicies: ['all_runs', 'silent'],
  overlapPolicy: 'skip',
  missedRunPolicy: 'skip',
  manualRun: false,
  authEnabledDispatch: false,
  runHistory: true,
  ownedCancellation: true,
  persistentNotifications: true
}

test.describe('Automation once (运行一次) contract & draft', () => {
  test('accepts once schedule and capabilities in response validators', () => {
    const runAt = Date.parse('2026-12-15T02:00:00.000Z')
    expect(isAutomationSchedule({ kind: 'once', runAt, timeZone: 'Asia/Shanghai' })).toBe(true)
    expect(isAutomationSchedule({ kind: 'once', runAt: -1, timeZone: 'Asia/Shanghai' })).toBe(false)
    expect(isAutomationSchedule({ kind: 'once', runAt, timeZone: '' })).toBe(false)
    expect(validateAutomationCapabilities(capabilities).schedules).toContain('once')
  })

  test('round-trips once schedule through AutomationDraft and formats scheduleLabel', () => {
    const runAt = Date.parse('2026-12-15T02:00:00.000Z')
    const draft = createAutomationDraft({ capabilities, now: Date.parse('2026-12-14T10:00:00.000Z') })
    expect(draft.runAt).toBe(Date.parse('2026-12-14T10:10:00.000Z'))

    const onceDraft = { ...draft, name: '明天早会提醒', message: '发送早会纪要模板', repeat: 'once' as const, runAt, timeZone: 'Asia/Shanghai' }
    expect(draftErrors(onceDraft, capabilities)).toEqual({})
    expect(scheduleFromDraft(onceDraft)).toEqual({ kind: 'once', runAt, timeZone: 'Asia/Shanghai' })

    const loaded = createAutomationDraft({
      capabilities,
      job: {
        id: 'job-once-1',
        name: '明天早会提醒',
        message: '发送早会纪要模板',
        enabled: true,
        createdAt: Date.now(),
        configuration: {
          version: 2,
          schedule: { kind: 'once', runAt, timeZone: 'Asia/Shanghai' },
          target: { kind: 'standalone' },
          notificationPolicy: 'all_runs',
          toolProfile: 'general'
        }
      }
    })
    expect(loaded.repeat).toBe('once')
    expect(loaded.runAt).toBe(runAt)
    expect(scheduleLabel({
      configuration: {
        version: 2,
        schedule: { kind: 'once', runAt, timeZone: 'Asia/Shanghai' },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general'
      }
    })).toContain('运行一次')
  })

  test('rejects once draft when engine capabilities do not advertise once', () => {
    const legacyCaps: CronCapabilities = { ...capabilities, schedules: ['interval', 'calendar', 'legacy'] }
    const runAt = Date.parse('2026-12-15T02:00:00.000Z')
    const draft = { ...createAutomationDraft({ capabilities: legacyCaps }), name: '测试', message: '执行', repeat: 'once' as const, runAt, timeZone: 'Asia/Shanghai' }
    expect(draftErrors(draft, legacyCaps).schedule).toBe('当前引擎不支持这种执行规则。')
  })
})

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
    server.on('error', reject)
  })
}

async function waitEngineReady(baseUrl: string, headers: Record<string, string>, timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastStatus = 0
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/cron/capabilities`, { headers })
      lastStatus = res.status
      if (res.ok) return
    } catch { /* engine still starting */ }
    await new Promise(r => setTimeout(r, 300))
  }
  throw new Error(`Engine at ${baseUrl} did not become ready within ${timeoutMs}ms (lastStatus=${lastStatus})`)
}

function cleanEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
    value === undefined || /API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ENCRYPTION|ELECTRON_|NODE_OPTIONS|^AETHER_|^DATA_DIR$|^WORKSPACE_|^SKILLS_|^AUTH_/i.test(key) ? [] : [[key, value]]))
}

test.describe('Automation once real engine E2E', () => {
  test('capabilities -> preview -> create -> list -> delete round-trip on built engine', async () => {
    test.setTimeout(60000)
    const root = resolve(__dirname, '..')
    const engineEntry = resolve(process.env.AETHER_E2E_ENGINE_ENTRY || join(root, '../ai-agent-engine/dist/main.js'))
    const tmpBase = join(root, '.e2e-tmp/automation-once')
    mkdirSync(tmpBase, { recursive: true })
    const dataDir = mkdtempSync(join(tmpBase, 'run-'))
    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`
    const instanceToken = randomBytes(32).toString('hex')
    const authHeaders = { 'x-aether-instance-token': instanceToken }
    let proc: ChildProcess | undefined
    let engineOutput = ''
    try {
      proc = spawn(process.execPath, [engineEntry], {
        cwd: dataDir,
        env: {
          ...cleanEnv(),
          ENCRYPTION_KEY: randomBytes(32).toString('hex'),
          AETHER_ENGINE_HOST: '127.0.0.1',
          AETHER_ENGINE_PORT: String(port),
          AETHER_INSTANCE_TOKEN: instanceToken,
          AETHER_DESKTOP_OWNED: '1',
          AETHER_GLOBAL_DIR: dataDir,
          DATA_DIR: dataDir,
          WORKSPACE_ROOT: join(dataDir, 'workspace'),
          SKILLS_ROOT: join(dataDir, 'skills'),
          AETHER_SQLITE_MODE: 'memory',
          AETHER_CRON_ENABLED: 'true',
          AUTH_ENABLED: 'false',
          AETHER_RUNTIME_PROFILE: 'full'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      proc.stdout?.on('data', chunk => { engineOutput += String(chunk) })
      proc.stderr?.on('data', chunk => { engineOutput += String(chunk) })
      await waitEngineReady(baseUrl, authHeaders).catch(err => { throw new Error(`${err.message}\nEngine output:\n${engineOutput.slice(-2000)}`) })

      // 1. Capabilities
      const capsRes = await fetch(`${baseUrl}/api/v1/cron/capabilities`, { headers: authHeaders })
      expect(capsRes.status).toBe(200)
      const capsJson = await capsRes.json() as { data: unknown }
      const caps = validateAutomationCapabilities(capsJson.data)
      expect(caps.schedules).toContain('once')

      // 2. Preview once schedule
      const runAt = Math.floor((Date.now() + 60 * 60_000) / 60_000) * 60_000
      const schedule = { kind: 'once' as const, runAt, timeZone: 'Asia/Shanghai' }
      const previewRes = await fetch(`${baseUrl}/api/v1/cron/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ schedule, count: 3 })
      })
      expect(previewRes.status).toBe(200)
      const previewJson = await previewRes.json() as { data: unknown }
      const preview = validateAutomationPreview(previewJson.data, schedule)
      expect(preview.nextRunAt).toBe(runAt)
      expect(preview.occurrences).toEqual([runAt])
      expect(preview.summary).toContain('仅一次')

      // 3. Create once job
      const createRes = await fetch(`${baseUrl}/api/v1/cron`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          name: 'E2E 一次性定时任务',
          message: '输出当前状态',
          enabled: true,
          configuration: {
            version: 2,
            schedule,
            target: { kind: 'standalone' },
            notificationPolicy: 'all_runs',
            toolProfile: 'general'
          }
        })
      })
      expect(createRes.status).toBe(200)
      const createJson = await createRes.json() as { data: unknown }
      const created = validateAutomationJob(createJson.data)
      expect(created.configuration?.schedule).toEqual(schedule)
      expect(created.nextRunAt).toBe(runAt)
      expect(scheduleLabel(created)).toContain('运行一次')

      // 4. List & verify persisted
      const listRes = await fetch(`${baseUrl}/api/v1/cron`, { headers: authHeaders })
      expect(listRes.status).toBe(200)
      const listJson = await listRes.json() as { data: Array<{ id: string }> }
      expect(listJson.data.some(item => item.id === created.id)).toBe(true)

      // 5. Delete & cleanup
      const delRes = await fetch(`${baseUrl}/api/v1/cron/${encodeURIComponent(created.id)}`, { method: 'DELETE', headers: authHeaders })
      expect(delRes.status).toBe(200)
    } finally {
      if (proc && !proc.killed) {
        proc.kill()
        await new Promise(r => setTimeout(r, 300))
      }
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
