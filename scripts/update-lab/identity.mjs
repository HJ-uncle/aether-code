/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { execFile } from 'node:child_process'
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate
} from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { temporaryCertificate } from './tls.mjs'

const filename = 'v1.dpapi'
const invalid = '本地更新身份损坏、已过期或不属于当前用户，已拒绝自动重建。'

// Only the fixed script is passed on the command line. Both input and output are binary pipes.
function dpapi(input, encrypt) {
  const executable = join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $stream = New-Object System.IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($stream)
    $purpose = [Text.Encoding]::UTF8.GetBytes('aether-code/update-lab/identity/v1')
    $result = [Security.Cryptography.ProtectedData]::${encrypt ? 'Protect' : 'Unprotect'}(
      $stream.ToArray(), $purpose, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
  `
  return new Promise((accept, reject) => {
    const fail = () => reject(new Error(encrypt ? 'Windows 当前用户 DPAPI 加密失败。' : invalid))
    const child = execFile(
      executable,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15000, encoding: 'buffer', maxBuffer: 65536 },
      (error, output) => (error || !output.length ? fail() : accept(output))
    )
    child.stdin.on('error', fail)
    child.stdin.end(input)
  })
}

function parse(bytes) {
  try {
    const { key, cert, privateKey, publicKey } = JSON.parse(bytes.toString('utf8'))
    const leaf = new X509Certificate(cert)
    const signing = createPrivateKey(privateKey)
    if (
      !key.startsWith('-----BEGIN PRIVATE KEY-----') ||
      !cert.startsWith('-----BEGIN CERTIFICATE-----') ||
      !privateKey.startsWith('-----BEGIN PRIVATE KEY-----') ||
      !publicKey.startsWith('-----BEGIN PUBLIC KEY-----') ||
      leaf.ca ||
      leaf.subjectAltName !== 'IP Address:127.0.0.1' ||
      !leaf.verify(leaf.publicKey) ||
      !leaf.checkPrivateKey(createPrivateKey(key)) ||
      Date.parse(leaf.validFrom) > Date.now() ||
      Date.parse(leaf.validTo) <= Date.now() ||
      signing.asymmetricKeyType !== 'ed25519' ||
      !createPublicKey(signing).equals(createPublicKey(publicKey))
    )
      throw new Error(invalid)
    return { key, cert, privateKey, publicKey }
  } catch {
    // Never forward parser diagnostics that could contain private data.
    throw new Error(invalid)
  } finally {
    bytes.fill(0)
  }
}

async function load(folder) {
  const path = join(folder, filename)
  if (!(await lstat(folder)).isDirectory()) throw new Error(invalid)
  const files = await readdir(folder)
  if (files.length !== 1 || files[0] !== filename) throw new Error(invalid)
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 65536)
    throw new Error(invalid)
  return parse(await dpapi(await readFile(path), false))
}

async function generate(parent) {
  const tls = await temporaryCertificate(365, parent)
  try {
    const pair = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    })
    const bytes = Buffer.from(
      JSON.stringify({ key: tls.key, cert: tls.cert.toString('utf8'), ...pair })
    )
    try {
      return await dpapi(bytes, true)
    } finally {
      bytes.fill(0)
    }
  } finally {
    await tls.remove()
  }
}

export async function localIdentity(directory) {
  if (process.platform !== 'win32')
    throw new Error('本地更新身份仅支持 Windows CurrentUser DPAPI。')
  const root = resolve(directory)
  await mkdir(root, { recursive: true })
  if (!(await lstat(root)).isDirectory()) throw new Error('本地更新身份目录不可为链接。')
  const folder = join(root, 'identity')
  const staging = join(root, 'identity.pending')
  const names = await readdir(root)
  if (names.includes('identity.pending')) throw new Error('本地更新身份创建冲突或上次创建中断。')
  if (names.includes('identity')) return load(folder)

  // One exclusive creator. Windows directory rename publishes the whole record without replacing an existing directory.
  await mkdir(staging)
  try {
    const ciphertext = await generate(staging)
    await writeFile(join(staging, filename), ciphertext, { flag: 'wx', flush: true })
    const identity = await load(staging)
    await rename(staging, folder)
    return identity
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}
