/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
// Minimal NSIS fixtures only; never target an installed product.
import assert from 'node:assert/strict'
import { downloadPair } from './transport.mjs'
import { labOptions, trustedSigner } from './trusted.mjs'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const source = join(root, 'native/update-helper')
const fixtureOnly = process.argv[2] === '--fixture-only'
const result = {
  fixture: 'NOT_RUN',
  authenticode: 'NOT_RUN',
  scenarios: [],
  scope: fixtureOnly ? 'fixture-only' : 'full'
}
// app-builder-lib/out/toolsets/windows.js pins this exact offline NSIS distribution.
const nsisHash = '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const text = (file) => readFileSync(file, 'utf8')
function directory(path) {
  if (!existsSync(path)) mkdirSync(path)
  const info = lstatSync(path)
  assert(info.isDirectory() && !info.isSymbolicLink(), 'Refusing redirected lab path')
  return path
}

function run(command, args, cwd, input, expected = 0) {
  const env = { ...process.env, TMP: cwd, TEMP: cwd, TMPDIR: cwd }
  delete env.NSISDIR
  delete env.NSISCONFDIR
  const job = spawnSync(command, args, {
    env,
    cwd,
    input,
    windowsHide: true,
    timeout: 60000,
    encoding: 'utf8'
  })
  if (job.error) throw job.error
  assert.equal(
    job.status,
    expected,
    `${command} returned ${job.status}: ${job.stdout} ${job.stderr}`
  )
  return job.stdout.trim()
}

async function main() {
  assert(
    process.argv.length === 2 || (fixtureOnly && process.argv.length === 3),
    'Usage: node scripts/update-lab/native.mjs [--fixture-only]'
  )
  assert.equal(process.platform, 'win32', 'Windows required')
  const windows = process.env.SystemRoot
  const system = join(windows, 'System32')
  const base = directory(join(directory(join(root, '.e2e-tmp')), 'update-lab'))
  const lab = (result.directory = mkdtempSync(join(base, 'native-')))
  const vendor = join(root, 'node_modules/@electron/windows-sign/vendor/signtool.exe')
  result.preflight = {
    isolatedVM: 'not attested',
    approvedTestCertificate: 'not provided (no store access)',
    signTool: existsSync(vendor)
      ? 'project vendor binary present, not invoked'
      : 'not found in project',
    machine: run(
      join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference='Stop'; (Get-CimInstance Win32_ComputerSystem).Model"
      ],
      lab
    )
  }
  const options = fixtureOnly ? null : labOptions(result.preflight.machine, process.env)
  const signer = options && trustedSigner(options, root, lab, run)
  if (signer) {
    result.preflight.isolatedVM = 'operator confirmed; VM model checked'
    result.preflight.approvedTestCertificate = 'lab-only preflight passed'
    result.preflight.signTool = 'configured lab tool'
    result.authenticode = 'INCOMPLETE'
  }
  const cache = join(
    process.env.ELECTRON_BUILDER_CACHE || join(process.env.LOCALAPPDATA, 'electron-builder/Cache'),
    'downloads'
  )
  const archive = readdirSync(cache)
    .map((entry) => join(cache, entry, 'nsis-3.0.4.1.7z'))
    .find(existsSync)
  assert(archive, 'No local pinned NSIS archive; will not download or trust an arbitrary makensis')
  const bytes = readFileSync(archive)
  assert.equal(digest(bytes), nsisHash, 'NSIS distribution integrity mismatch')
  const local = join(lab, 'nsis.7z')
  writeFileSync(local, bytes, { flag: 'wx' })
  const tools = directory(join(lab, 'tools'))
  run(join(system, 'tar.exe'), ['-xf', local], tools)
  const compiler = join(tools, 'Bin/makensis.exe')
  result.nsis = { sha256: nsisHash, version: run(compiler, ['/VERSION'], lab) }
  const host = join(lab, 'lab-host.exe')
  run(
    join(windows, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    [
      '/nologo',
      '/warnaserror+',
      '/reference:System.Web.Extensions.dll',
      `/out:${host}`,
      join(source, 'Transaction.cs'),
      join(source, 'LabHost.cs')
    ],
    lab
  )
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const fixture = new Map()
  writeFileSync(join(lab, 'fixture.nsi'), readFileSync(join(source, 'LabFixture.nsi')))
  for (const version of ['1.0.0', '2.0.0']) {
    writeFileSync(join(lab, `${version}.txt`), version)
    run(compiler, ['/NOCONFIG', `/DVERSION=${version}`, 'fixture.nsi'], lab)
    const name = `fixture-${version}.exe`
    signer?.sign(name)
    const exe = readFileSync(join(lab, name))
    const signature = sign(null, exe, privateKey)
    assert(!verify(null, Buffer.concat([exe, Buffer.from([1])]), publicKey, signature))
    fixture.set(version, { exe, signature, name })
  }
  result.integrity = 'ephemeral Ed25519 (tampering rejected) + SHA-512; not Authenticode'
  // These self-signed probe copies are never executed and cannot satisfy the trusted-chain gate.
  if (!signer) {
    const probe = directory(join(lab, 'signature-probe'))
    for (const { name, exe } of fixture.values())
      writeFileSync(join(probe, name), exe, { flag: 'wx' })
    try {
      result.ephemeralProbe = JSON.parse(
        run(
          join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
          [
            '-NoProfile',
            '-NonInteractive',
            '-File',
            join(root, 'scripts/update-lab/native-ephemeral.ps1')
          ],
          probe
        )
      )
    } catch (error) {
      result.ephemeralProbe = { unavailable: error.message }
    }
  }
  const downloaded = await downloadPair(lab, fixture)
  result.https = 'PASS'
  const { inspectInterruptedUpdate, confirmHealthy, isQuarantined } =
    await import('../../src/main/updates/helper.ts')
  for (const scenario of ['upgrade', 'rollback', 'install-cut', 'rollback-cut']) {
    const cwd = directory(join(lab, scenario))
    writeFileSync(join(cwd, 'lab-only'), '')
    const input = { app: process.execPath }
    for (const [version, { signature, name }] of fixture) {
      const file = join(cwd, name)
      writeFileSync(
        file,
        readFileSync(version === '1.0.0' ? downloaded.previous : downloaded.target),
        { flag: 'wx' }
      )
      const data = readFileSync(file)
      assert(verify(null, data, publicKey, signature))
      signer?.verify(file)
      const key = version === '1.0.0' ? 'previousSha512' : 'targetSha512'
      input[key] = downloaded[key]
      assert.equal(createHash('sha512').update(data).digest('base64'), input[key])
    }
    const cut = scenario.endsWith('-cut')
    const rollback = scenario.startsWith('rollback')
    run(host, [], cwd, JSON.stringify(input) + '\n', cut ? 86 : 0)
    const journal = join(cwd, 'journal')
    const phase = text(join(journal, 'txn-LAB001/phase'))
    const installed = text(join(cwd, 'payload/version.txt'))
    const applied = text(join(cwd, 'applied.log'))
    assert.equal(installed, rollback ? '1.0.0' : '2.0.0')
    assert.equal(applied, rollback ? '1.0.0\n2.0.0\n1.0.0\n' : '1.0.0\n2.0.0\n')
    assert.equal(
      phase,
      {
        upgrade: 'awaiting-health',
        rollback: 'rolled-back',
        'install-cut': 'installing',
        'rollback-cut': 'rolling-back'
      }[scenario]
    )
    const inspection = await inspectInterruptedUpdate(journal, installed)
    if (cut) assert.match(inspection, rollback ? /回滚/ : /安装/)
    else if (rollback) assert.equal(inspection, null)
    else assert.match(inspection, /健康确认/)
    await confirmHealthy(journal, installed)
    // Reopen the persisted journal in a fresh process, not just a second call in this one.
    const helperURL = new URL('../../src/main/updates/helper.ts', import.meta.url)
    const nextBoot = JSON.parse(
      run(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { inspectInterruptedUpdate } from ${JSON.stringify(helperURL.href)};
       console.log(JSON.stringify(await inspectInterruptedUpdate(process.argv[1], process.argv[2])))`,
          journal,
          installed
        ],
        cwd
      )
    )
    assert.equal(nextBoot, cut ? inspection : null)
    assert.equal(isQuarantined(journal, '2.0.0'), scenario !== 'upgrade')
    assert.equal(text(join(cwd, 'applied.log')), applied)
    assert.equal(text(join(cwd, 'payload/version.txt')), installed)
    result.scenarios.push({
      scenario,
      phase,
      installed,
      applied: applied.trim().split('\n'),
      nextBoot
    })
  }
  if (signer) {
    result.authenticode = 'PASS'
    result.integrity = 'lab Authenticode + RFC 3161 + Ed25519 + SHA-512'
  }
  result.fixture = 'PASS'
}

try {
  await main()
  if (!fixtureOnly && result.authenticode !== 'PASS') process.exitCode = 2
} catch (error) {
  process.exitCode = 1
  result.error = error.message
  if (result.nsis) result.fixture = 'FAIL'
} finally {
  const report = JSON.stringify(result, null, 2)
  if (result.directory) writeFileSync(resolve(result.directory, 'report.json'), report)
  console.log(report)
}
