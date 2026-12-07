export const RESULT_THUMBNAIL_EDGE = 512
const MAX_PIXELS = 16_777_216
const MAX_EDGE = 16_384
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])

export function supportsResultImageThumbnail(mimeType: string): boolean { return RASTER_TYPES.has(mimeType) }

export interface ResultImageThumbnail {
  blob: Blob
  width: number
  height: number
}

function rasterHeader(bytes: Uint8Array, mime: string): { width: number; height: number; animated: boolean } | undefined {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (offset: number, size: number): string => String.fromCharCode(...bytes.subarray(offset, offset + size))
  let width = 0, height = 0, animated = false
  if (mime === 'image/png' && bytes.length >= 33 && v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a && ascii(12, 4) === 'IHDR') {
    width = v.getUint32(16); height = v.getUint32(20)
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = v.getUint32(offset)
      if (size > bytes.length - offset - 12) return undefined
      const type = ascii(offset + 4, 4)
      if (type === 'acTL') animated = true
      if (type === 'IDAT') break
      offset += size + 12
    }
  } else if (mime === 'image/jpeg' && bytes.length >= 4 && v.getUint16(0) === 0xffd8) {
    for (let offset = 2; offset + 4 <= bytes.length;) {
      if (bytes[offset++] !== 0xff) break
      while (bytes[offset] === 0xff) offset++
      if (offset + 3 > bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xda || marker === 0xd9) break
      const size = v.getUint16(offset)
      if (size < 2 || size > bytes.length - offset) break
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 7) {
        height = v.getUint16(offset + 3); width = v.getUint16(offset + 5); break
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
      const bits = v.getUint32(21, true)
      width = 1 + (bits & 0x3fff); height = 1 + ((bits >>> 14) & 0x3fff)
    } else if (type === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      width = v.getUint16(26, true) & 0x3fff; height = v.getUint16(28, true) & 0x3fff
    }
  } else if (mime === 'image/gif' && bytes.length >= 13 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) {
    width = v.getUint16(6, true); height = v.getUint16(8, true); animated = true
  } else if (mime === 'image/bmp' && bytes.length >= 26 && ascii(0, 2) === 'BM') {
    width = Math.abs(v.getInt32(18, true)); height = Math.abs(v.getInt32(22, true))
  }
  return width && height ? { width, height, animated } : undefined
}

export async function createResultImageThumbnail(bytes: Uint8Array<ArrayBuffer>, mimeType: string, signal: AbortSignal): Promise<ResultImageThumbnail> {
  signal.throwIfAborted()
  const header = rasterHeader(bytes, mimeType)
  if (!header) throw new Error('此图片无法生成缩略图，可选择查看原图')
  if (Math.max(header.width, header.height) > MAX_EDGE || header.width * header.height > MAX_PIXELS) {
    throw new Error('图片尺寸超过缩略图限制，可选择查看原图')
  }
  const original = new Blob([bytes], { type: mimeType })
  const bitmap = await createImageBitmap(original)
  try {
    signal.throwIfAborted()
    const { width, height } = bitmap
    const scale = Math.min(1, RESULT_THUMBNAIL_EDGE / Math.max(width, height))
    if (scale === 1 && !header.animated && original.size <= 256 * 1024) return { blob: original, width, height }
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法生成图片缩略图')
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 })
    signal.throwIfAborted()
    return { blob, width, height }
  } finally { bitmap.close() }
}
