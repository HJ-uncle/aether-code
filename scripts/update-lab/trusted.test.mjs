import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { labOptions } from './trusted.mjs'

const env = {
  AETHER_LAB_DISPOSABLE: 'yes',
  AETHER_LAB_SIGNTOOL: resolve('signtool.exe'),
  AETHER_LAB_SIGN_SUBJECT: 'CN=Aether Lab Only Temp-1',
  AETHER_LAB_SIGN_THUMBPRINT: 'A'.repeat(40),
  AETHER_LAB_SIGN_TIMESTAMP_URL: 'https://127.0.0.1:8443/timestamp'
}
test('no implicit production signing; require lab-specific identity and isolated machine', () => {
  assert.equal(labOptions('Virtual Machine', { AETHER_WIN_SIGN_SUBJECT: 'CN=Release' }), null)
  assert.equal(labOptions('Virtual Machine', env).subject, env.AETHER_LAB_SIGN_SUBJECT)
  assert.throws(() => labOptions('MS-7E06', env))
  for (const patch of [
    { AETHER_LAB_DISPOSABLE: '' },
    { AETHER_LAB_SIGN_SUBJECT: 'CN=Release' },
    { AETHER_WIN_SIGN_THUMBPRINT: env.AETHER_LAB_SIGN_THUMBPRINT },
    { AETHER_LAB_SIGN_TIMESTAMP_URL: 'https://example.org/' }
  ]) {
    assert.throws(() => labOptions('Virtual Machine', { ...env, ...patch }))
  }
})
