/** Exercise all desktop runtime sources with the real launch builder. No running Electron or user state is needed. */
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp', 'desktop-project-startup-paths')
const sources = ['env', 'dev-sibling', 'bundled', 'imported'] as const
let probe = ''
test.beforeAll(async () => {
  const result = await build({ bundle: true, platform: 'node', format: 'cjs', write: false,
    stdin: { resolveDir: root, contents: `import { runtimeEnvironment } from './src/main/engine/runtime';
      import { join } from 'node:path';
      const [source, profile, project] = process.argv.slice(2), pkg = join(process.cwd(), source);
      const runtime = { source, root: pkg, entryPath: join(pkg, 'dist', 'main.js'), nodePath: process.execPath };
      const { cwd, env } = runtimeEnvironment(runtime, project);
      console.log(JSON.stringify({ cwd, privateRoot: env.WORKSPACE_ROOT, legacyAlias: env.AETHER_WORKSPACE_ROOT,
        projectConfig: env.AETHER_DESKTOP_PROJECT_CONFIG_ROOT, globalDir: env.AETHER_GLOBAL_DIR, db: env.AETHER_ASSOCIATED_DB }));` },
    plugins: [{ name: 'test-profile', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'app', namespace: 'test-profile' }))
      builder.onLoad({ filter: /.*/, namespace: 'test-profile' }, () => ({ contents: `export const app = { isPackaged: false,
        getAppPath: () => process.cwd(), getPath: key => { if (key !== 'userData') throw Error('Unexpected Electron path'); return process.argv[3] } }` }))
    } }],
  })
  probe = result.outputFiles[0].text
})

test('四种桌面引擎均从上次项目读取配置，不把项目、父进程目录或快照当作私有根', async () => {
  mkdirSync(fixtures, { recursive: true })
  const fixture = mkdtempSync(join(fixtures, 'run-')), globalDir = join(fixture, 'global'), home = join(fixture, 'home')
  const profile = join(fixture, 'profile'), project = join(fixture, 'project'), inherited = join(fixture, 'parent-workspace')
  const file = join(fixture, 'check.cjs'); writeFileSync(file, probe)
  const os = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)))
  function launch(source: typeof sources[number], profileDir: string, selected?: string, useGlobal = true) {
    const child = spawnSync(process.execPath, [file, source, profileDir, ...(selected ? [selected] : [])], { cwd: fixture,
      env: { ...os, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), ...(useGlobal ? { AETHER_GLOBAL_DIR: globalDir } : {}),
        WORKSPACE_ROOT: inherited, AETHER_WORKSPACE_ROOT: inherited, AETHER_DESKTOP_PROJECT_CONFIG_ROOT: inherited },
      encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    expect(child.error ?? child.stderr).toBe(''); expect(child.status).toBe(0)
    return JSON.parse(child.stdout)
  }
  try {
    mkdirSync(project); mkdirSync(home)
    for (const source of sources) {
      mkdirSync(join(fixture, source, 'SKILLs'), { recursive: true })
      const privateRoot = join(profile, 'engine', 'state', 'workspace')
      const cwd = source === 'bundled' || source === 'imported' ? dirname(privateRoot) : join(fixture, source, 'dist')
      expect(launch(source, profile, project)).toEqual({ cwd, privateRoot, legacyAlias: privateRoot, projectConfig: project, globalDir, db: join(globalDir, 'state', 'associations.db') })
      const other = join(fixture, 'other-profile'), otherRoot = join(other, 'engine', 'state', 'workspace')
      expect(launch(source, other, undefined, false)).toMatchObject({ privateRoot: otherRoot, legacyAlias: otherRoot, projectConfig: otherRoot, globalDir: join(home, '.aether') })
    }
  } finally {
    if (lstatSync(fixture).isSymbolicLink() || dirname(realpathSync(fixture)) !== realpathSync(fixtures) || !basename(fixture).startsWith('run-')) throw new Error('Unexpected fixture location')
    rmSync(fixture, { recursive: true, force: true })
  }
})
