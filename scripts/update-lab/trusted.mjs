/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import windows from '../sign-windows-release.cjs'

// Opt in only in a dedicated disposable VM. Do not inherit production signing settings.
export function labOptions(machine, env) {
  if (!Object.keys(env).some((key) => key.startsWith('AETHER_LAB_'))) return null
  assert.equal(env.AETHER_LAB_DISPOSABLE, 'yes', 'Requires an explicitly authorized disposable VM')
  assert(
    /^(Virtual Machine|VMware Virtual Platform|VirtualBox|KVM|QEMU|Standard PC \(.+\))$/i.test(
      machine
    ),
    'Unrecognized VM model'
  )
  const options = windows.signingOptions({
    AETHER_WIN_SIGNTOOL: env.AETHER_LAB_SIGNTOOL,
    AETHER_WIN_SIGN_THUMBPRINT: env.AETHER_LAB_SIGN_THUMBPRINT,
    AETHER_WIN_SIGN_SUBJECT: env.AETHER_LAB_SIGN_SUBJECT,
    AETHER_WIN_SIGN_TIMESTAMP_URL: env.AETHER_LAB_SIGN_TIMESTAMP_URL
  })
  assert(
    /^CN=Aether Lab Only [a-z0-9-]+$/i.test(options.subject),
    'A dedicated lab-only publisher is required'
  )
  assert.notEqual(options.thumbprint, env.AETHER_WIN_SIGN_THUMBPRINT?.trim().toUpperCase())
  assert.equal(
    new URL(options.timestamp).hostname,
    '127.0.0.1',
    'Requires the lab loopback RFC 3161 service'
  )
  return options
}

export function trustedSigner(options, root, lab, run) {
  const { tool, subject, thumbprint, timestamp } = options
  const verify = (mode, ...args) =>
    run(
      join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        join(root, 'scripts/verify-windows-release.ps1'),
        '-Mode',
        mode,
        '-SignTool',
        tool,
        '-ExpectedSubject',
        subject,
        '-ExpectedThumbprint',
        thumbprint,
        ...args
      ],
      lab
    )
  verify('Preflight')
  return {
    sign(name) {
      assert(/^fixture-[12]\.0\.0\.exe$/.test(name))
      const file = join(lab, name)
      run(
        tool,
        [
          'sign',
          '/s',
          'My',
          '/sha1',
          thumbprint,
          '/fd',
          'SHA256',
          '/tr',
          timestamp,
          '/td',
          'SHA256',
          file
        ],
        lab
      )
      verify('File', '-Artifact', file)
    },
    verify(file) {
      verify('File', '-Artifact', file)
    }
  }
}
