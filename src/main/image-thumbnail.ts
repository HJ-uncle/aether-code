import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { app } from 'electron'
import { MAX_FINAL_RESULT_ASSET_BYTES } from '../shared/final-result'
import type { ImageThumbnailResult } from '../shared/ipc'

export const RESULT_THUMBNAIL_EDGE = 512
export const MAX_THUMBNAIL_OUTPUT_BYTES = 2 * 1024 * 1024
const PASSTHROUGH_MAX_BYTES = 256 * 1024
const MAX_IMAGE_EDGE = 16_384
const MAX_IMAGE_PIXELS = 16_777_216
const MAGIC = Buffer.from('AETHUMB1', 'ascii')
const MAX_META_BYTES = 4096
const MAX_CONCURRENT_ENCODES = 3
const MAX_BACKGROUND_ENCODES = 2

export type ThumbnailEncodePriority = 'foreground' | 'background'

const SUPPORTED_INPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])
const PASSTHROUGH_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
}

interface ThumbnailMeta {
  mimeType: string
  width: number
  height: number
  thumbWidth: number
  thumbHeight: number
}

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

export function supportsThumbnailMime(mimeType: string): boolean {
  return SUPPORTED_INPUT_MIMES.has(mimeType.toLowerCase())
}

export function thumbnailMimeForPath(filePath: string): string | undefined {
  return EXT_TO_MIME[path.extname(filePath).toLowerCase()]
}

function rasterHeader(bytes: Buffer, mime: string): { width: number; height: number; animated: boolean } | undefined {
  const ascii = (offset: number, size: number): string => bytes.subarray(offset, offset + size).toString('ascii')
  let width = 0, height = 0, animated = false
  if (mime === 'image/png' && bytes.length >= 33 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a && ascii(12, 4) === 'IHDR') {
    width = bytes.readUInt32BE(16)
    height = bytes.readUInt32BE(20)
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset)
      if (size > bytes.length - offset - 12) return undefined
      const type = ascii(offset + 4, 4)
      if (type === 'acTL') animated = true
      if (type === 'IDAT') break
      offset += size + 12
    }
  } else if (mime === 'image/jpeg' && bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8) {
    for (let offset = 2; offset + 4 <= bytes.length;) {
      if (bytes[offset++] !== 0xff) break
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset + 3 > bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xda || marker === 0xd9) break
      const size = bytes.readUInt16BE(offset)
      if (size < 2 || size > bytes.length - offset) break
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 7) {
        height = bytes.readUInt16BE(offset + 3)
        width = bytes.readUInt16BE(offset + 5)
        break
      }
      offset += size
    }
  } else if (mime === 'image/webp' && bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const type = ascii(12, 4)
    if (type === 'VP8X') {
      animated = Boolean(bytes[20] & 2)
      width = 1 + bytes[24] + bytes[25] * 256 + bytes[26] * 65536
      height = 1 + bytes[27] + bytes[28] * 256 + bytes[29] * 65536
    } else if (type === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21)
      width = 1 + (bits & 0x3fff)
      height = 1 + ((bits >>> 14) & 0x3fff)
    } else if (type === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      width = bytes.readUInt16LE(26) & 0x3fff
      height = bytes.readUInt16LE(28) & 0x3fff
    }
  } else if (mime === 'image/gif' && bytes.length >= 13 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    width = bytes.readUInt16LE(6)
    height = bytes.readUInt16LE(8)
    animated = true
  } else if (mime === 'image/bmp' && bytes.length >= 26 && ascii(0, 2) === 'BM') {
    width = Math.abs(bytes.readInt32LE(18))
    height = Math.abs(bytes.readInt32LE(22))
  }
  return width > 0 && height > 0 ? { width, height, animated } : undefined
}

let activeEncodes = 0
let activeBackgroundEncodes = 0
const foregroundEncodeQueue: Array<() => void> = []
const backgroundEncodeQueue: Array<() => void> = []

function drainEncodeQueues(): void {
  while (activeEncodes < MAX_CONCURRENT_ENCODES) {
    const nextForeground = foregroundEncodeQueue.shift()
    if (nextForeground) {
      activeEncodes++
      nextForeground()
      continue
    }
    if (activeBackgroundEncodes < MAX_BACKGROUND_ENCODES) {
      const nextBackground = backgroundEncodeQueue.shift()
      if (nextBackground) {
        activeEncodes++
        activeBackgroundEncodes++
        nextBackground()
        continue
      }
    }
    break
  }
}

async function withEncodeSlot<T>(
  signal: AbortSignal | undefined,
  priority: ThumbnailEncodePriority,
  work: () => Promise<T>
): Promise<T> {
  signal?.throwIfAborted()
  const canStartImmediately = priority === 'foreground'
    ? activeEncodes < MAX_CONCURRENT_ENCODES
    : activeEncodes < MAX_CONCURRENT_ENCODES && activeBackgroundEncodes < MAX_BACKGROUND_ENCODES
  if (canStartImmediately) {
    activeEncodes++
    if (priority === 'background') activeBackgroundEncodes++
  } else {
    const queue = priority === 'foreground' ? foregroundEncodeQueue : backgroundEncodeQueue
    await new Promise<void>((resolve, reject) => {
      const start = (): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        const idx = queue.indexOf(start)
        if (idx >= 0) queue.splice(idx, 1)
        reject(signal?.reason ?? new Error('缩略图生成已取消'))
      }
      queue.push(start)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  try {
    signal?.throwIfAborted()
    return await work()
  } finally {
    activeEncodes--
    if (priority === 'background') activeBackgroundEncodes--
    drainEncodeQueues()
  }
}

export async function generateMainImageThumbnail(
  bytes: Buffer,
  rawMime: string,
  signal?: AbortSignal,
  maxEdge = RESULT_THUMBNAIL_EDGE,
  priority: ThumbnailEncodePriority = 'foreground'
): Promise<ImageThumbnailResult> {
  const mimeType = rawMime.toLowerCase()
  if (!supportsThumbnailMime(mimeType)) {
    throw new Error('此图片格式暂不支持生成缩略图，可选择查看原图')
  }
  if (!bytes.length || bytes.length > MAX_FINAL_RESULT_ASSET_BYTES) {
    throw new Error('图片大小超过缩略图处理限制，可选择查看原图')
  }
  const header = rasterHeader(bytes, mimeType)
  if (!header) {
    throw new Error('此图片无法生成缩略图，可选择查看原图')
  }
  if (Math.max(header.width, header.height) > MAX_IMAGE_EDGE || header.width * header.height > MAX_IMAGE_PIXELS) {
    throw new Error('图片尺寸超过缩略图限制，可选择查看原图')
  }

  return withEncodeSlot(signal, priority, async () => {
    const canvasMod = await import('@napi-rs/canvas').catch(() => {
      throw new Error('图片解码组件不可用')
    })
    let img: Awaited<ReturnType<typeof canvasMod.loadImage>>
    try {
      img = await canvasMod.loadImage(bytes)
    } catch {
      throw new Error('此图片无法解码，可选择查看原图')
    }
    signal?.throwIfAborted()
    const width = img.width
    const height = img.height
    if (!width || !height || Math.max(width, height) > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) {
      throw new Error('图片尺寸超过缩略图限制，可选择查看原图')
    }
    const scale = Math.min(1, maxEdge / Math.max(width, height))
    if (scale === 1 && !header.animated && bytes.length <= PASSTHROUGH_MAX_BYTES && PASSTHROUGH_MIMES.has(mimeType)) {
      return {
        bytes: Uint8Array.from(bytes),
        mimeType,
        width,
        height,
        thumbWidth: width,
        thumbHeight: height
      }
    }
    const thumbWidth = Math.max(1, Math.round(width * scale))
    const thumbHeight = Math.max(1, Math.round(height * scale))
    const canvas = canvasMod.createCanvas(thumbWidth, thumbHeight)
    try {
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, 0, 0, thumbWidth, thumbHeight)
      const encoded = await canvas.encode('webp', 82)
      signal?.throwIfAborted()
      if (!encoded.length || encoded.length > MAX_THUMBNAIL_OUTPUT_BYTES) {
        throw new Error('缩略图输出超过容量限制')
      }
      return {
        bytes: Uint8Array.from(encoded),
        mimeType: 'image/webp',
        width,
        height,
        thumbWidth,
        thumbHeight
      }
    } finally {
      canvas.width = canvas.height = 1
    }
  })
}

function packThumbnail(thumb: ImageThumbnailResult): Buffer {
  const meta = Buffer.from(JSON.stringify({
    mimeType: thumb.mimeType,
    width: thumb.width,
    height: thumb.height,
    thumbWidth: thumb.thumbWidth,
    thumbHeight: thumb.thumbHeight
  } satisfies ThumbnailMeta), 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(meta.length, 0)
  return Buffer.concat([MAGIC, length, meta, Buffer.from(thumb.bytes.buffer, thumb.bytes.byteOffset, thumb.bytes.byteLength)])
}

function unpackThumbnail(raw: Buffer): ImageThumbnailResult | undefined {
  if (raw.length < MAGIC.length + 4 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) return undefined
  const metaLength = raw.readUInt32BE(MAGIC.length)
  if (!metaLength || metaLength > MAX_META_BYTES || MAGIC.length + 4 + metaLength >= raw.length) return undefined
  const payloadOffset = MAGIC.length + 4 + metaLength
  const payloadLength = raw.length - payloadOffset
  if (payloadLength <= 0 || payloadLength > MAX_THUMBNAIL_OUTPUT_BYTES) return undefined
  try {
    const meta = JSON.parse(raw.subarray(MAGIC.length + 4, payloadOffset).toString('utf8')) as Partial<ThumbnailMeta>
    if (
      typeof meta.mimeType !== 'string' || !PASSTHROUGH_MIMES.has(meta.mimeType) ||
      !Number.isSafeInteger(meta.width) || (meta.width ?? 0) <= 0 ||
      !Number.isSafeInteger(meta.height) || (meta.height ?? 0) <= 0 ||
      !Number.isSafeInteger(meta.thumbWidth) || (meta.thumbWidth ?? 0) <= 0 ||
      !Number.isSafeInteger(meta.thumbHeight) || (meta.thumbHeight ?? 0) <= 0
    ) return undefined
    return {
      bytes: Uint8Array.from(raw.subarray(payloadOffset)),
      mimeType: meta.mimeType,
      width: meta.width!,
      height: meta.height!,
      thumbWidth: meta.thumbWidth!,
      thumbHeight: meta.thumbHeight!
    }
  } catch {
    return undefined
  }
}

function cacheRoot(): string {
  try {
    return path.join(app.getPath('userData'), 'image-thumbnails')
  } catch {
    return path.join(os.tmpdir(), 'aether-image-thumbnails')
  }
}

async function scanCacheDirectory(root: string): Promise<{ files: string[]; bytes: number; dirs: string[] }> {
  const files: string[] = []
  const dirs: string[] = []
  let bytes = 0
  const walk = async (dir: string, isRoot: boolean): Promise<void> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, false)
      } else if (entry.isFile()) {
        try {
          const stat = await fs.lstat(fullPath)
          if (!stat.isFile() || stat.isSymbolicLink()) continue
          files.push(fullPath)
          bytes += stat.size
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    if (!isRoot) dirs.push(dir)
  }
  await walk(root, true)
  return { files, bytes, dirs }
}

export async function getLocalThumbnailCacheStats(): Promise<{ files: number; bytes: number }> {
  const { files, bytes } = await scanCacheDirectory(cacheRoot())
  return { files: files.length, bytes }
}

export async function clearLocalThumbnailCache(): Promise<{ removedFiles: number; freedBytes: number }> {
  const root = cacheRoot()
  const { files, bytes, dirs } = await scanCacheDirectory(root)
  let removedFiles = 0
  let freedBytes = 0
  for (const filePath of files) {
    try {
      const stat = await fs.lstat(filePath)
      if (!stat.isFile() || stat.isSymbolicLink()) continue
      await fs.unlink(filePath)
      removedFiles++
      freedBytes += stat.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Skip locked/transient files so cleanup completes best-effort.
      }
    }
  }
  // Remove now-empty shard directories without deleting cacheRoot itself.
  for (const dir of dirs) {
    await fs.rmdir(dir).catch(() => {})
  }
  return { removedFiles, freedBytes: Math.min(freedBytes, bytes) || freedBytes }
}

const inflightLocal = new Map<string, Promise<ImageThumbnailResult>>()

async function cacheFileForHash(hash: string, create = false): Promise<string> {
  const root = cacheRoot()
  const directory = path.join(root, hash.slice(0, 2))
  if (create) await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  return path.join(directory, `${hash}.v1.thumb`)
}

async function readCached(hash: string): Promise<ImageThumbnailResult | undefined> {
  try {
    const file = await cacheFileForHash(hash)
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_THUMBNAIL_OUTPUT_BYTES + MAX_META_BYTES + 16) return undefined
    return unpackThumbnail(await fs.readFile(file))
  } catch {
    return undefined
  }
}

async function writeCached(hash: string, thumb: ImageThumbnailResult): Promise<void> {
  const file = await cacheFileForHash(hash, true)
  const temp = `${file}.${randomUUID()}.tmp`
  const handle = await fs.open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(packThumbnail(thumb))
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await fs.link(temp, file).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

function fileVersionKey(canonicalPath: string, stat: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint }): string {
  return digest(JSON.stringify({
    path: process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath,
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    ino: stat.ino.toString()
  }))
}

export async function warmLocalImageThumbnail(filePath: string, bytes: Buffer): Promise<void> {
  const mimeType = thumbnailMimeForPath(filePath)
  if (!mimeType || !bytes.length || bytes.length > MAX_FINAL_RESULT_ASSET_BYTES) return
  try {
    const canonical = await fs.realpath(filePath)
    const stat = await fs.lstat(canonical, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink()) return
    const key = fileVersionKey(canonical, stat)
    if (await readCached(key)) return
    const thumb = await generateMainImageThumbnail(bytes, mimeType, undefined, RESULT_THUMBNAIL_EDGE, 'background')
    await writeCached(key, thumb)
  } catch {
    // Pre-generation is best-effort; original file write stays unaffected.
  }
}

export async function readLocalFileThumbnail(canonicalFilePath: string, signal?: AbortSignal): Promise<ImageThumbnailResult> {
  signal?.throwIfAborted()
  const mimeType = thumbnailMimeForPath(canonicalFilePath)
  if (!mimeType) {
    throw new Error('此图片格式暂不支持生成缩略图，可选择查看原图')
  }
  const before = await fs.lstat(canonicalFilePath, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error('图片文件不可用')
  }
  if (before.size <= 0n || before.size > BigInt(MAX_FINAL_RESULT_ASSET_BYTES)) {
    throw new Error('图片大小超过缩略图处理限制，可选择查看原图')
  }
  const key = fileVersionKey(canonicalFilePath, before)
  const cached = await readCached(key)
  if (cached) return cached

  let task = inflightLocal.get(key)
  if (!task) {
    task = (async () => {
      const again = await readCached(key)
      if (again) return again
      const raw = await fs.readFile(canonicalFilePath)
      const after = await fs.lstat(canonicalFilePath, { bigint: true })
      if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || after.ino !== before.ino) {
        throw new Error('图片在读取时已变化，请重试')
      }
      const generated = await generateMainImageThumbnail(raw, mimeType)
      await writeCached(key, generated).catch(() => {})
      return generated
    })()
    inflightLocal.set(key, task)
    void task.finally(() => {
      if (inflightLocal.get(key) === task) inflightLocal.delete(key)
    })
  }
  return await new Promise<ImageThumbnailResult>((resolve, reject) => {
    const onAbort = (): void => reject(signal?.reason ?? new Error('缩略图读取已取消'))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    task!.then(
      value => {
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal?.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}
