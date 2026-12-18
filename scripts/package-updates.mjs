import { execFileSync } from 'node:child_process'
import { createPublicKey } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import release from './sign-windows-release.cjs'

// Only signed opt-in Windows releases carry an updater. No runtime URL or key override.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- native ESM build hook
export function packageUpdates(appOutDir) {
  const url = process.env.AETHER_UPDATE_URL?.trim()
  const publicKey = process.env.AETHER_UPDATE_PUBLIC_KEY?.trim()
  if (!url && !publicKey) return
  const output = release.releaseDirectory(process.env.AETHER_WIN_RELEASE_OUTPUT)
  if (resolve(appOutDir) !== join(output, 'win-unpacked'))
    throw new Error('更新助手必须在独立发行目录中构建')
  const source = new URL(url)
  if (
    source.protocol !== 'https:' ||
    source.username ||
    source.password ||
    source.search ||
    source.hash ||
    source.hostname === 'example.com' ||
    !publicKey?.startsWith('-----BEGIN PUBLIC KEY-----') ||
    !publicKey.endsWith('-----END PUBLIC KEY-----') ||
    createPublicKey(publicKey).asymmetricKeyType !== 'ed25519'
  ) {
    throw new Error('需要正式 HTTPS 更新目录和 Ed25519 发行公钥')
  }
  const { tool, thumbprint, timestamp } = release.signingOptions()
  const resources = join(appOutDir, 'resources')
  const helper = join(resources, 'update-helper.exe')
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./build-update-helper.mjs', import.meta.url)), helper],
    { stdio: 'inherit' }
  )
  execFileSync(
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
      helper
    ],
    { stdio: 'inherit' }
  )
  release.runVerification('File', ['-Artifact', helper])
}
