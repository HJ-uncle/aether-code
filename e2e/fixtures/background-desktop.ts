import { _electron as electron, expect, type ElectronApplication } from '@playwright/test'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Operate an isolated desktop through CDP without presenting its window or taking OS focus. */
export async function launchBackgroundDesktop(
  root: string, entry: string, profile: string, env: Record<string, string>, fixturePreload?: string,
): Promise<ElectronApplication> {
  const artifactsDir = join(profile, 'playwright-artifacts')
  mkdirSync(artifactsDir, { recursive: true })
  const app = await electron.launch({ cwd: root, env, artifactsDir,
    args: ['-r', join(__dirname, 'background-electron.cjs'), ...(fixturePreload ? ['-r', fixturePreload] : []), entry, `--user-data-dir=${profile}`] })
  try {
    const win = await app.browserWindow(await app.firstWindow())
    try {
      expect(await win.evaluate(w => ({ visible: w.isVisible(), focused: w.isFocused(),
        focusable: process.platform === 'linux' ? false : w.isFocusable() }))).toEqual({ visible: false, focused: false, focusable: false })
    } finally { await win.dispose() }
    const actual = await app.evaluate(({ app }) => app.getPath('userData'))
    expect(relative(realpathSync(profile), realpathSync(actual)), 'desktop must own the disposable profile').toBe('')
    return app
  } catch (cause) { await app.close(); throw cause }
}
