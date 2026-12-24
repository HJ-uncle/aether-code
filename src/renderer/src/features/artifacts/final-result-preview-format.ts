import type { FinalResultItem } from '@shared/final-result'
import { extensionOf } from '@renderer/core/editor/preview'
import { documentKindFor } from '../documents/document-kind'

const MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'xlsm',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/csv': 'csv', 'text/tab-separated-values': 'tsv',
  'text/markdown': 'md', 'text/mdx': 'mdx',
  'text/html': 'html',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico', 'image/avif': 'avif', 'image/apng': 'apng',
  'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/ogg': 'ogv', 'video/quicktime': 'mov',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/webm': 'webm'
}

export const DELIVERABLE_CARD_EXTENSIONS = new Set([
  'doc', 'docx', 'pdf', 'ppt', 'pptx', 'xls', 'xlsm', 'xlsx'
])

const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov'])
const AUDIO_EXTENSIONS = new Set(['wav', 'mp3', 'ogg', 'm4a', 'aac', 'flac', 'webm'])

export type PublishedMediaFormat =
  | 'mp4' | 'm4v' | 'webm' | 'ogv' | 'mov'
  | 'wav' | 'mp3' | 'ogg' | 'm4a' | 'aac' | 'flac'

export function publishedMediaKind(item: Pick<FinalResultItem, 'kind' | 'mimeType'>): 'video' | 'audio' | undefined {
  if (item.kind !== 'file') return undefined
  const mime = item.mimeType.toLowerCase()
  const ext = MIME_EXTENSIONS[mime]
  if (!ext) return undefined
  if (mime.startsWith('video/') && VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (mime.startsWith('audio/') && AUDIO_EXTENSIONS.has(ext)) return 'audio'
  return undefined
}

export function publishedMediaFormat(item: Pick<FinalResultItem, 'kind' | 'mimeType'>): PublishedMediaFormat | undefined {
  const kind = publishedMediaKind(item)
  if (!kind) return undefined
  return MIME_EXTENSIONS[item.mimeType.toLowerCase()] as PublishedMediaFormat | undefined
}

export function streamMediaDeliverableKind(item: Pick<FinalResultItem, 'mediaAssetId' | 'mimeType'>): 'video' | 'audio' | undefined {
  if (!item.mediaAssetId) return undefined
  const mime = item.mimeType.toLowerCase()
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return undefined
}

/** Display names can omit or change an extension. Only the published MIME and
 * original path choose the parser; the user's label stays unchanged everywhere. */
export function finalResultPreviewFormat(item: Pick<FinalResultItem, 'mimeType' | 'path'>): string {
  const originalName = item.path.replace(/\\/g, '/').split('/').at(-1) ?? ''
  const originalExtension = /\.([a-z\d]{1,16})$/i.exec(originalName)?.[1].toLowerCase()
  const extension = MIME_EXTENSIONS[item.mimeType.toLowerCase()] ?? originalExtension ?? 'bin'
  return `asset.${extension}`
}

export function isOfficeDocument(item: Pick<FinalResultItem, 'mimeType' | 'path'>): boolean {
  return documentKindFor(finalResultPreviewFormat(item)) !== null
}

export function isDeliverableCardFile(item: Pick<FinalResultItem, 'kind' | 'mimeType' | 'path'>): boolean {
  if (isOfficeDocument(item) || Boolean(publishedMediaFormat(item))) return true
  return DELIVERABLE_CARD_EXTENSIONS.has(extensionOf(finalResultPreviewFormat(item)))
}
