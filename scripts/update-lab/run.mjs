/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const scope = process.argv[2] ?? 'all'
if (process.argv.length > 3 || !['--unit', '--lab', 'all'].includes(scope))
  throw new Error('Expected --unit, --lab or no arguments')
const base = join(root, '.e2e-tmp', 'update-lab')
mkdirSync(base, { recursive: true })
const output = mkdtempSync(join(base, 'run-'))
const checks = []
function run(name, args, cwd = root) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' })
  const status =
    result.status === 0 ? 'PASS' : name === 'native' && result.status === 2 ? 'BLOCKED' : 'FAIL'
  checks.push({ name, status, code: result.status, error: result.error?.message })
  console.log(`[update-lab] ${name}: ${status}`)
}
if (scope !== '--lab') {
  run('desktop', [
    'node_modules/vitest/vitest.mjs',
    'run',
    'src/main/updates',
    'src/main/__tests__/update',
    'src/main/__tests__/shutdown.test.ts',
    'src/main/__tests__/bundled-engine-init.test.ts'
  ])
  run('source', [
    '--test',
    'scripts/update-lab/source.test.mjs',
    'scripts/update-lab/identity.test.mjs',
    'scripts/update-lab/local-feed.test.mjs',
    'scripts/update-lab/trusted.test.mjs'
  ])
}
if (scope === 'all') {
  for (const name of ['node', 'web'])
    run(name, [
      'node_modules/typescript/bin/tsc',
      '--noEmit',
      '--composite',
      'false',
      '-p',
      `tsconfig.${name}.json`
    ])
  const engine = join(root, '..', 'ai-agent-engine')
  run('engine-types', ['node_modules/typescript/bin/tsc', '--noEmit', '--pretty', 'false'], engine)
  run(
    'engine-readiness',
    ['node_modules/vitest/vitest.mjs', 'run', 'update-readiness', 'update-schema', 'update-gate'],
    engine
  )
  run('docs', ['scripts/check.mjs'], join(root, 'docs/plugin-api'))
  run('docs-build', ['scripts/build.mjs'], join(root, 'docs/plugin-api'))
  run('docs-test', [
    'node_modules/@playwright/test/cli.js',
    'test',
    '--config',
    'e2e/config/playwright.config.ts',
    'e2e/plugin-api-reference.spec.ts',
    '--output',
    join(output, 'docs-tests')
  ])
  run('build', ['node_modules/electron-vite/bin/electron-vite.js', 'build'])
}
if (scope !== '--unit')
  run('native', ['scripts/update-lab/native.mjs', ...(scope === '--lab' ? ['--fixture-only'] : [])])
const code = checks.some((c) => c.status === 'FAIL')
  ? 1
  : checks.some((c) => c.status === 'BLOCKED')
    ? 2
    : 0
const path = join(output, 'report.json')
writeFileSync(path, JSON.stringify({ scope, checks, code }, null, 2), { flag: 'wx' })
console.log(`[update-lab] ${path}`)
process.exitCode = code
