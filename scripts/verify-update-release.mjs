import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import yaml from 'js-yaml'
import windowsRelease from './sign-windows-release.cjs'

const [directory, url, channel = 'stable', rollback, reviewPath, ...extra] = process.argv.slice(2)
if (!directory || !url || extra.length || !['stable', 'beta'].includes(channel)) {
  throw new Error(
    '用法: node scripts/verify-update-release.mjs <发行目录> <HTTPS基础目录> [stable|beta] [回滚发行目录 兼容性审阅JSON]'
  )
}
const base = new URL(url)
if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
  throw new Error('需要 HTTPS 基础目录')
}
if (!base.pathname.endsWith('/')) base.pathname += '/'

/** @returns {number[]} */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- native Node.js module
function parts(version) {
  const match =
    typeof version === 'string' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(version)
  if (!match) throw new Error('发行版本无效')
  const numbers = match.slice(1, match[4] === undefined ? 4 : 5).map(Number)
  if (!numbers.every(Number.isSafeInteger)) throw new Error('发行版本无效')
  if (numbers.length === 3) numbers.push(Infinity)
  return numbers
}

/** @returns {Promise<{version: string, size: number, sha512: string, url: string}>} */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- native Node.js module
async function verifyRelease(dir) {
  const record = JSON.parse(await readFile(join(dir, windowsRelease.manifestName), 'utf8'))
  const { version } = record
  parts(version)
  if (
    record.schemaVersion !== 1 ||
    record.platform !== 'win32-x64' ||
    record.name !== 'aether-code'
  ) {
    throw new Error('Windows 发行记录不匹配')
  }
  const { installer } = windowsRelease.artifactPaths(record)
  const file = join(dir, installer)
  const info = await lstat(file)
  if (!info.isFile() || !info.size) throw new Error('安装包无效')
  const latest = yaml.load(await readFile(join(dir, 'latest.yml'), 'utf8'), {
    schema: yaml.JSON_SCHEMA
  })
  const entry = latest.files?.[0]
  if (
    latest.version !== version ||
    latest.path !== installer ||
    !Array.isArray(latest.files) ||
    latest.files.length !== 1 ||
    entry?.url !== installer ||
    entry.size !== info.size ||
    entry.sha512 !== latest.sha512
  ) {
    throw new Error('latest.yml 版本、安装包、大小或摘要不一致')
  }
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  let size = 0
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk)
    sha512.update(chunk)
    size += chunk.length
  }
  if (record.sha256?.installer !== `sha256:${sha256.digest('hex')}`)
    throw new Error('发行记录 SHA-256 不一致')
  if (size !== info.size || latest.sha512 !== sha512.digest('base64'))
    throw new Error('latest.yml 校验失败')
  return { version, size, sha512: latest.sha512, url: new URL(installer, base).href }
}

const release = await verifyRelease(directory)
if (channel === 'stable' && release.version.includes('-')) throw new Error('稳定通道不接受预发行版')
if (Boolean(rollback) !== Boolean(reviewPath)) throw new Error('回滚包和兼容性审阅必须配对提供')
if (rollback) {
  release.rollback = await verifyRelease(rollback)
  const a = parts(release.version)
  const b = parts(release.rollback.version)
  const i = a.findIndex((n, index) => n !== b[index])
  if (i === -1 || a[i] < b[i]) throw new Error('回滚版本必须早于新版本')
  const review = JSON.parse(await readFile(reviewPath, 'utf8'))
  if (
    review.from !== release.rollback.version ||
    review.to !== release.version ||
    review.targetSha512 !== release.sha512 ||
    review.previousSha512 !== release.rollback.sha512
  ) {
    throw new Error('兼容性审阅必须匹配两个已验证的安装包和版本')
  }
  const { parseCompatibility } = await import('../src/main/updates/compatibility.ts')
  release.compatibility = parseCompatibility(review.compatibility)
  if (!release.compatibility) throw new Error('未确认双向数据兼容性，不可发布自动更新')
}
// Sign these exact UTF-8 bytes offline; no credentials or publishing in this step.
process.stdout.write(
  JSON.stringify({ schemaVersion: 1, platform: 'win32-x64', channel, ...release })
)
