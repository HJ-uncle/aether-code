import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import windowsRelease from '../sign-windows-release.cjs'

const {
  artifactPaths,
  makeManifest,
  nativeEngineHelpers,
  releaseDirectory,
  sha256,
  signingOptions,
  signingRole,
  stageAndSignEngineNativeHelpers,
  verifySignedNativeBundleManifest
} = windowsRelease
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const env = {
  AETHER_WIN_SIGNTOOL: join(root, 'approved-sdk', 'signtool.exe'),
  AETHER_WIN_SIGN_THUMBPRINT: 'a'.repeat(40),
  AETHER_WIN_SIGN_SUBJECT: 'CN=Aether Release Test',
  AETHER_WIN_SIGN_TIMESTAMP_URL: 'https://timestamp.example.com/rfc3161'
}
const app = { name: 'aether-code', version: '1.2.3' }
const engineBuildId = `sha256:${'b'.repeat(64)}`

function fixture(t) {
  const scratch = join(root, '.e2e-tmp', 'windows-release')
  mkdirSync(scratch, { recursive: true })
  assert.equal(realpathSync(scratch), scratch)
  const directory = mkdtempSync(join(scratch, 'test-'))
  t.after(() => {
    assert.equal(realpathSync(directory), directory)
    rmSync(directory, { recursive: true, force: true })
  })
  const write = (name, bytes) => {
    const file = join(directory, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
    return file
  }
  return { directory, write }
}

test('release signing requires an approved certificate, SDK and timestamp service', () => {
  assert.deepEqual(signingOptions(env), {
    tool: env.AETHER_WIN_SIGNTOOL,
    thumbprint: 'A'.repeat(40),
    subject: env.AETHER_WIN_SIGN_SUBJECT,
    timestamp: env.AETHER_WIN_SIGN_TIMESTAMP_URL
  })
  assert.throws(() => signingOptions({ ...env, AETHER_WIN_SIGNTOOL: 'signtool.exe' }), /SignTool/)
  assert.throws(() => signingOptions({ ...env, AETHER_WIN_SIGN_THUMBPRINT: '' }), /THUMBPRINT/)
  assert.throws(() => signingOptions({ ...env, AETHER_WIN_SIGN_TIMESTAMP_URL: '' }), /RFC 3161/)
  assert.throws(() => signingOptions({ ...env, AETHER_WIN_SIGN_TIMESTAMP_URL: 'https://example.com/?secret=1' }), /HTTPS/)
  assert.throws(() => signingOptions({ ...env, ELECTRON_BUILDER_OFFLINE: 'true' }), /离线模式/)
  assert.throws(() => signingOptions({ ...env, WIN_CSC_LINK: 'not-a-real-certificate' }), /PFX/)
})

test('the NSIS signing policy selects exactly three known paths and leaves vendor EXEs untouched', () => {
  const output = releaseDirectory(join(root, 'dist', 'win-release-a1b2c3'))
  const paths = artifactPaths(app)
  assert.equal(paths.uninstaller, 'aether-code-1.2.3-setup.__uninstaller.exe')
  for (const [role, path] of Object.entries(paths)) assert.equal(signingRole(output, join(output, path), paths), role)
  for (const path of [
    'resources/elevate.exe',
    'resources/toolchains/win32-x64/git/cmd/git.exe',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
    'resources/engine/win32-x64/dist/core/command-jobs/assets/command-supervisor.exe',
    'resources/engine/win32-x64/dist/core/command-jobs/assets/aether-sandbox-runner.exe',
    'resources/engine/win32-x64/dist/tools/desktop/assets/aether-desktop-cua.exe'
  ]) {
    assert.equal(signingRole(output, join(output, 'win-unpacked', path), paths), null)
  }
  assert.throws(() => signingRole(output, join(output, 'foreign', paths.installer), paths), /未知/)
  assert.throws(() => signingRole(output, join(output, '..', paths.installer), paths), /未知/)
  assert.throws(() => signingRole(output, join(output, 'win-unpacked', 'other.exe'), paths), /未知/)
  assert.throws(() => signingRole(output, paths.application, paths), /绝对路径/)
  assert.throws(() => releaseDirectory(join(root, 'dist')), /独立/)
})

test('the release config inherits default NSIS resources and enables one SHA-256 signing pass', () => {
  const output = join(root, 'dist', 'win-release-test')
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict')
    const { getConfig } = require('app-builder-lib/out/util/config/config')
    getConfig(process.cwd(), './scripts/electron-builder.win-release.cjs').then(config => {
      assert.equal(config.directories.output, process.env.AETHER_WIN_RELEASE_OUTPUT)
      assert.equal(config.afterPack, './scripts/verify-packaged-runtime.mjs')
      assert.equal(config.nsis.artifactName, '\${name}-\${version}-setup.\${ext}')
      assert.equal(config.nsis.script, undefined)
      assert.deepEqual(config.win.target, [{ target: 'nsis', arch: ['x64'] }])
      assert.deepEqual(config.win.signExts, ['!command-supervisor.exe', '!aether-sandbox-runner.exe', '!aether-desktop-cua.exe'])
      assert.equal(config.win.forceCodeSigning, true)
      assert.equal(config.win.signtoolOptions.sign, './scripts/sign-windows-release.cjs')
      assert.deepEqual(config.win.signtoolOptions.signingHashAlgorithms, ['sha256'])
    }).catch(error => { console.error(error); process.exitCode = 1 })
  `], {
    cwd: root,
    env: { ...env, SystemRoot: process.env.SystemRoot, AETHER_WIN_RELEASE_OUTPUT: output },
    encoding: 'utf8'
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
})

test('a missing signing record or a changed final installer cannot yield a candidate manifest', async t => {
  const { directory, write } = fixture(t)
  const paths = artifactPaths(app)
  const options = signingOptions(env)
  const application = await sha256(write(paths.application, 'application bytes'))
  const uninstaller = await sha256(write(paths.uninstaller, 'uninstaller bytes'))
  const installer = await sha256(write(paths.installer, 'installer bytes'))
  const journal = entries => write('.windows-release-signing.jsonl', entries.map(([role, sha256]) => JSON.stringify({ role, sha256 })).join('\n'))
  await assert.rejects(makeManifest(app, directory, options, engineBuildId), /签名记录不完整/)
  journal([['application', application], ['installer', installer]])
  await assert.rejects(makeManifest(app, directory, options, engineBuildId), /签名记录不完整/)
  journal([['application', application], ['uninstaller', uninstaller], ['installer', installer]])
  const manifest = await makeManifest(app, directory, options, engineBuildId)
  assert.deepEqual(manifest.sha256, { application, uninstaller, installer })
  assert.deepEqual(manifest.publisher, { thumbprint: options.thumbprint, subject: options.subject })
  write(paths.installer, 'changed installer bytes')
  await assert.rejects(makeManifest(app, directory, options, engineBuildId), /记录不一致：installer/)
})

test('release refuses to build without signing configuration and cannot fall back to unsigned packaging', () => {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('AETHER_WIN_')))
  const result = spawnSync(process.execPath, ['scripts/build-windows-full.mjs', '--release'], {
    cwd: root, env: { ...environment, npm_execpath: 'not-a-real-npm-cli' }, encoding: 'utf8'
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, process.platform === 'win32' && process.arch === 'x64' ? /AETHER_WIN_SIGNTOOL/ : /Windows/)
  assert.equal(result.stdout, '')
})

const quote = value => `'${value.replaceAll("'", "''")}'`
function verifyInPowerShell(tool, command) {
  const script = join(root, 'scripts', 'verify-windows-release.ps1')
  const source = `
$ErrorActionPreference = 'Stop'
$verify = ${quote(script)}
$verification = @{ SignTool = ${quote(tool)}; ExpectedThumbprint = ('A' * 40); ExpectedSubject = 'CN=Aether Release Test' }
function Assert-Rejected([string]$Reason, [hashtable]$Options) {
  try {
    & $verify @verification @Options
  } catch {
    if ($_.Exception.Message -notlike "*$Reason*") { throw }
    return
  }
  throw "Unexpectedly accepted a release file with: $Reason"
}
${command}
`
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
}

// Negative cases verify the gate without calling a signing provider or changing the trust store.
test('Windows verification refuses an unsigned file, wrong publisher, missing timestamp or changed hash', { skip: process.platform !== 'win32' }, t => {
  const { write } = fixture(t)
  const artifact = write('candidate.exe', 'not an executable')
  const tool = write('signtool.exe', '')
  verifyInPowerShell(tool, `
$file = @{ Mode = 'File'; Artifact = ${quote(artifact)}; ExpectedInstallerSha256 = ('sha256:' + ('0' * 64)) }
Assert-Rejected 'SHA-256 does not match' $file
$file.ExpectedInstallerSha256 = ''
Assert-Rejected 'Invalid expected installer SHA-256' $file
$file.Remove('ExpectedInstallerSha256')
Assert-Rejected 'valid embedded Authenticode signature' $file
function Get-AuthenticodeSignature {
  [pscustomobject]@{ SignatureType = 'Authenticode'; Status = 'Valid'; SignerCertificate = $signer; TimeStamperCertificate = $null }
}
$signer = [pscustomobject]@{ Thumbprint = 'A' * 40; Subject = 'CN=Other Publisher' }
Assert-Rejected 'does not match the approved release certificate' $file
$signer.Subject = 'CN=Aether Release Test'
Assert-Rejected 'Missing Authenticode timestamp' $file
`)
})

test('installed verification requires both approved digests and rejects replaced or malformed manifests', { skip: process.platform !== 'win32' }, async t => {
  const { directory, write } = fixture(t)
  const installer = await sha256(write(artifactPaths(app).installer, 'untrusted installer bytes'))
  const manifest = {
    schemaVersion: 1, platform: 'win32-x64', ...app, engineBuildId,
    publisher: { thumbprint: 'A'.repeat(40), subject: env.AETHER_WIN_SIGN_SUBJECT },
    sha256: { installer, application: installer, uninstaller: installer }
  }
  const approved = write('approved.json', JSON.stringify(manifest))
  const approvedDigest = await sha256(approved)
  const replaced = write('replaced.json', JSON.stringify({ ...manifest, sha256: { ...manifest.sha256, uninstaller: engineBuildId } }))
  const malformed = write('malformed.json', JSON.stringify({ ...manifest, sha256: { ...manifest.sha256, uninstaller: [] } }))
  const malformedDigest = await sha256(malformed)
  verifyInPowerShell(write('signtool.exe', ''), `
$installed = @{ Mode = 'Installed'; Manifest = ${quote(approved)}; InstallDirectory = ${quote(directory)}; ExpectedInstallerSha256 = ${quote(installer)} }
Assert-Rejected 'requires independently approved installer and manifest' $installed
$installed.ExpectedManifestSha256 = ${quote(approvedDigest)}
Assert-Rejected 'valid embedded Authenticode signature' $installed
$installed.Manifest = ${quote(replaced)}
Assert-Rejected 'Manifest SHA-256 does not match' $installed
$installed.Manifest = ${quote(malformed)}
$installed.ExpectedManifestSha256 = ${quote(malformedDigest)}
Assert-Rejected 'Invalid SHA-256 entry: uninstaller' $installed
`)
})

test('installed verification reports only the approved setup and matching installed files', { skip: process.platform !== 'win32' }, async t => {
  const { directory, write } = fixture(t)
  const setup = write(artifactPaths(app).installer, 'setup fixture')
  const application = write('current/aether-code.exe', 'application fixture')
  const uninstaller = write('current/Uninstall aether-code.exe', 'uninstaller fixture')
  write('previous/aether-code.exe', 'older application fixture')
  const installer = await sha256(setup)
  const manifest = write('windows-release-manifest.json', JSON.stringify({
    schemaVersion: 1, platform: 'win32-x64', ...app, engineBuildId,
    publisher: { thumbprint: 'A'.repeat(40), subject: env.AETHER_WIN_SIGN_SUBJECT },
    sha256: { installer, application: await sha256(application), uninstaller: await sha256(uninstaller) }
  }))
  const manifestSha256 = await sha256(manifest)
  verifyInPowerShell(write('signtool.exe', ''), `
function Get-AuthenticodeSignature {
  param([string]$LiteralPath)
  [pscustomobject]@{
    SignatureType = 'Authenticode'; Status = 'Valid'; TimeStamperCertificate = 'Fixture TSA'
    SignerCertificate = [pscustomobject]@{ Thumbprint = $verification.ExpectedThumbprint; Subject = $verification.ExpectedSubject }
  }
}
$fixtureState = [pscustomobject]@{ Verified = @(); ToolExit = 2 }
function Invoke-FixtureSignTool {
  if ($args.Count -ne 6 -or ($args[0..4] -join ' ') -cne 'verify /pa /all /v /tw') { throw 'Unexpected SignTool arguments' }
  $fixtureState.Verified += $args[5]
  $global:LASTEXITCODE = $fixtureState.ToolExit
}
Set-Alias -Name $verification.SignTool -Value Invoke-FixtureSignTool
$installed = @{
  Mode = 'Installed'; Manifest = ${quote(manifest)}; InstallDirectory = ${quote(dirname(application))}
  ExpectedInstallerSha256 = ${quote(installer)}; ExpectedManifestSha256 = ${quote(manifestSha256)}
}
Assert-Rejected 'SignTool verification failed' $installed
$fixtureState.ToolExit = 0
$fixtureState.Verified = @()
$receipt = & $verify @verification @installed | ConvertFrom-Json
if ($receipt.check -cne 'installed-authenticode' -or $receipt.sha256.installer -cne $installed.ExpectedInstallerSha256 -or
    $receipt.manifestSha256 -cne $installed.ExpectedManifestSha256 -or $receipt.version -cne '${app.version}') {
  throw 'Receipt does not identify the approved release'
}
if (($fixtureState.Verified -join '|') -cne (@(${quote(setup)}, ${quote(application)}, ${quote(uninstaller)}) -join '|')) {
  throw 'Expected SignTool verification of all three actual files'
}
$installed.InstallDirectory = ${quote(join(directory, 'previous'))}
Assert-Rejected 'Executable SHA-256 does not match' $installed
`)
})

test('stageAndSignEngineNativeHelpers signs first, verifies, then writes post-sign SHA-256 without mutating src', async t => {
  const { directory, write } = fixture(t)
  const options = signingOptions(env)
  const fakeEngine = join(directory, 'engine')
  const staging = join(directory, 'staging')
  mkdirSync(staging, { recursive: true })

  const unsignedDigests = {}
  for (const helper of nativeEngineHelpers) {
    const srcExe = write(join('engine', 'src', ...helper.relDir.split('/'), helper.exeName), `unsigned-${helper.id}-pe-bytes`)
    const digest = (await sha256(srcExe)).slice('sha256:'.length)
    unsignedDigests[helper.relExe] = digest
    write(join('engine', 'src', ...helper.relDir.split('/'), helper.shaName), `${digest}  ${helper.exeName}\n`)
  }

  const events = []
  const signedManifest = await stageAndSignEngineNativeHelpers(fakeEngine, staging, options, {
    signFile(stagedExe, opts, label) {
      events.push(`sign:${label}`)
      assert.equal(opts.thumbprint, options.thumbprint)
      // Simulate Authenticode + RFC 3161 timestamp mutating the PE binary bytes
      appendFileSync(stagedExe, `::SIGNED::${opts.thumbprint}`)
    },
    verifyFile(stagedExe, _opts, label) {
      events.push(`verify:${label}`)
      assert.ok(readFileSync(stagedExe, 'utf8').includes('::SIGNED::'))
    }
  })

  assert.deepEqual(events, [
    'sign:command-supervisor', 'verify:command-supervisor',
    'sign:aether-sandbox-runner', 'verify:aether-sandbox-runner',
    'sign:aether-desktop-cua', 'verify:aether-desktop-cua'
  ])
  assert.equal(signedManifest.schemaVersion, 1)
  assert.equal(signedManifest.signed, true)
  assert.deepEqual(signedManifest.publisher, { subject: options.subject, thumbprint: options.thumbprint })

  for (const helper of nativeEngineHelpers) {
    const srcExe = join(fakeEngine, 'src', ...helper.relDir.split('/'), helper.exeName)
    const stagedExe = join(staging, ...helper.relDir.split('/'), helper.exeName)
    const stagedSha = join(staging, ...helper.relDir.split('/'), helper.shaName)
    assert.equal((await sha256(srcExe)).slice('sha256:'.length), unsignedDigests[helper.relExe])
    const actualSignedTagged = await sha256(stagedExe)
    const actualSignedHex = actualSignedTagged.slice('sha256:'.length)
    assert.notEqual(actualSignedHex, unsignedDigests[helper.relExe])
    assert.equal(readFileSync(stagedSha, 'utf8').trim(), `${actualSignedHex}  ${helper.exeName}`)
    assert.equal(signedManifest.assets[helper.relExe].sha256, actualSignedTagged)
  }

  const fakeBundleManifest = {
    nativeAssets: {
      signed: true,
      publisher: { subject: options.subject, thumbprint: options.thumbprint },
      files: Object.fromEntries(nativeEngineHelpers.map(helper => [
        helper.relExe,
        { sha256: signedManifest.assets[helper.relExe].sha256 }
      ]))
    }
  }
  const verifiedDigests = verifySignedNativeBundleManifest(fakeBundleManifest, signedManifest, options)
  assert.equal(Object.keys(verifiedDigests).length, 3)

  assert.throws(() => verifySignedNativeBundleManifest({ nativeAssets: { signed: false } }, signedManifest, options), /未声明已签名/)
  assert.throws(() => verifySignedNativeBundleManifest({
    nativeAssets: { ...fakeBundleManifest.nativeAssets, publisher: { subject: options.subject, thumbprint: 'B'.repeat(40) } }
  }, signedManifest, options), /签名证书/)
  assert.throws(() => verifySignedNativeBundleManifest({
    nativeAssets: {
      ...fakeBundleManifest.nativeAssets,
      files: {
        ...fakeBundleManifest.nativeAssets.files,
        'core/command-jobs/assets/aether-sandbox-runner.exe': { sha256: `sha256:${'0'.repeat(64)}` }
      }
    }
  }, signedManifest, options), /哈希与签名结果不一致/)

  const failingStaging = join(directory, 'staging-fail')
  mkdirSync(failingStaging, { recursive: true })
  await assert.rejects(
    stageAndSignEngineNativeHelpers(fakeEngine, failingStaging, options, {
      signFile() {},
      verifyFile() { throw new Error('mock verify failed') }
    }),
    /mock verify failed/
  )
  assert.equal(existsSync(join(failingStaging, 'native-signing-manifest.json')), false)
})

test('makeManifest and verify-windows-release.ps1 validate nativeHelpers digests when present', { skip: process.platform !== 'win32' }, async t => {
  const { directory, write } = fixture(t)
  const paths = artifactPaths(app)
  const options = signingOptions(env)
  const setup = write(paths.installer, 'setup fixture')
  const application = write(paths.application, 'application fixture')
  const uninstaller = write(paths.uninstaller, 'uninstaller fixture')
  const digests = {
    application: await sha256(application),
    uninstaller: await sha256(uninstaller),
    installer: await sha256(setup)
  }
  write('.windows-release-signing.jsonl', [
    ['application', digests.application],
    ['uninstaller', digests.uninstaller],
    ['installer', digests.installer]
  ].map(([role, hash]) => JSON.stringify({ role, sha256: hash })).join('\n'))

  const validNativeHelpers = Object.fromEntries(nativeEngineHelpers.map((helper, idx) => [
    helper.relExe,
    `sha256:${String(idx + 1).repeat(64)}`
  ]))
  await assert.rejects(makeManifest(app, directory, options, engineBuildId, {}), /原生辅助程序签名摘要缺失/)
  const manifestObj = await makeManifest(app, directory, options, engineBuildId, validNativeHelpers)
  assert.deepEqual(manifestObj.nativeHelpers, validNativeHelpers)

  const validManifestFile = write('valid-native-manifest.json', JSON.stringify(manifestObj))
  const brokenManifestFile = write('broken-native-manifest.json', JSON.stringify({
    ...manifestObj,
    nativeHelpers: { ...validNativeHelpers, 'core/command-jobs/assets/aether-sandbox-runner.exe': 'not-a-sha256' }
  }))

  verifyInPowerShell(write('signtool.exe', ''), `
function Get-AuthenticodeSignature {
  param([string]$LiteralPath)
  [pscustomobject]@{
    SignatureType = 'Authenticode'; Status = 'Valid'; TimeStamperCertificate = 'Fixture TSA'
    SignerCertificate = [pscustomobject]@{ Thumbprint = $verification.ExpectedThumbprint; Subject = $verification.ExpectedSubject }
  }
}
function Invoke-FixtureSignTool { $global:LASTEXITCODE = 0 }
Set-Alias -Name $verification.SignTool -Value Invoke-FixtureSignTool
& $verify @verification -Mode Candidate -Manifest ${quote(validManifestFile)}
Assert-Rejected 'Invalid native helper SHA-256 entry' @{ Mode = 'Candidate'; Manifest = ${quote(brokenManifestFile)} }
`)
})
