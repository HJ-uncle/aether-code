export const MATERIAL_KINDS = {
  character: '角色',
  scene: '场景',
  object: '道具',
  product: '产品',
  style: '风格',
  other: '其他'
} as const
export type MaterialKind = keyof typeof MATERIAL_KINDS
export const MATERIAL_MAX_NAME = 32
export const MATERIAL_MAX_DESCRIPTION = 2000
export const MATERIAL_MAX_IMAGES = 12
export const MATERIAL_MAX_FILE_BYTES = 20 * 1024 * 1024
/** Sentinel partition for sessions using the default temporary scratch workspace (never a valid absolute path). */
export const DEFAULT_MATERIAL_SCOPE_KEY = '__default__'
export const SHARED_MATERIAL_SCOPE_KEY = '__shared__'

/** Generated task sandboxes are not projects the user deliberately picked. */
export function isSessionScratchPath(path: string): boolean {
  const segments = path.replace(/\\/g, '/').split('/').filter(Boolean)
  const name = segments.at(-1) ?? ''
  return /^work-(?:(?:home|transfer)-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name)
}

export function isDefaultMaterialBindingEpoch(epoch: string | undefined): boolean {
  return Boolean(epoch && /^(?:scratch|unbound):/i.test(epoch))
}

export function isDefaultMaterialWorkspace(root: string | null | undefined, bindingEpoch?: string): boolean {
  if (root === null || root === undefined) return true
  if (!root) return false
  return isSessionScratchPath(root) || isDefaultMaterialBindingEpoch(bindingEpoch)
}

export function materialScopeKey(storageKey: string, normalizedRootKey: string | null): string {
  return JSON.stringify([storageKey, normalizedRootKey ?? DEFAULT_MATERIAL_SCOPE_KEY])
}

export interface MaterialOrigin {
  sessionId: string
  runId: string
  assetId: string
  prompt?: string
}
export interface MaterialMedia {
  id: string
  sha256: string
  name: string
  mime: string
  size: number
  label: string
  origin?: MaterialOrigin
}
export interface MaterialCard {
  id: string
  version: number
  kind: MaterialKind
  name: string
  aliases: string[]
  description: string
  details: string
  images: MaterialMedia[]
  defaultImageId: string
  voice?: MaterialMedia
  voiceId?: string
  archived: boolean
}
export interface MaterialReceipt {
  /** The receiving workspace, not the catalogue partition the image came from. */
  projectKey: string
  materialId: string
  version: number
  kind: MaterialKind
  name: string
  description: string
  view: string
  imageId: string
  sha256: string
}
export const materialNameKey = (name: string): string => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
export function cleanMaterialName(raw: string): string {
  const name = raw.normalize('NFKC').trim().replace(/ +/gu, ' ')
  if (!name || [...name].length > MATERIAL_MAX_NAME || /[@\p{Cc}\p{Cf}]/u.test(raw.normalize('NFKC')))
    throw new Error(`素材名称或别名必须为 1–${MATERIAL_MAX_NAME} 个字符，不能含 @、换行或不可见字符。`)
  return name
}
export function isMaterialReceipt(value: unknown): value is MaterialReceipt {
  if (!value || typeof value !== 'object') return false
  const r = value as Partial<MaterialReceipt>
  const text = (v: unknown, max: number, min = 1): v is string => typeof v === 'string' && v.length >= min && v.length <= max
  return text(r.projectKey, 8192) && text(r.materialId, 128) && Number.isSafeInteger(r.version) && (r.version ?? 0) > 0 &&
    typeof r.kind === 'string' && Object.prototype.hasOwnProperty.call(MATERIAL_KINDS, r.kind) && text(r.name, 128) && text(r.description, 2048, 0) &&
    text(r.view, 128, 0) && text(r.imageId, 128) && typeof r.sha256 === 'string' && /^[a-f\d]{64}$/.test(r.sha256)
}
export function cloneMaterialReceipt(receipt: MaterialReceipt): MaterialReceipt {
  return {
    projectKey: receipt.projectKey,
    materialId: receipt.materialId,
    version: receipt.version,
    kind: receipt.kind,
    name: receipt.name,
    description: receipt.description,
    view: receipt.view,
    imageId: receipt.imageId,
    sha256: receipt.sha256
  }
}

export function makeMaterialReceipt(projectKey: string, card: MaterialCard, image: MaterialMedia): MaterialReceipt {
  return { projectKey, materialId: card.id, version: card.version, kind: card.kind, name: card.name,
    description: [card.description, card.details].filter(Boolean).join('；'), view: image.label,
    imageId: image.id, sha256: image.sha256 }
}

export interface MaterialBindingAttachment {
  material?: MaterialReceipt
  referenceLabel?: string
  mime?: string
  type?: string
}

const MATERIAL_BLOCK_START = '<!--aether-materials:v1-->'
const MATERIAL_BLOCK_END = '<!--/aether-materials-->'
const MATERIAL_BLOCK_HEADER = '本轮项目素材参考：'
const REF_FOOTER_RE = /\n<!--aether-refs:([^\r\n]*)-->[ \t]*(?:\r?\n)?$/
const TRAILING_MATERIAL_BLOCK_RE = /(?:^|\r?\n\r?\n)<!--aether-materials:v1-->\r?\n([\s\S]*?)\r?\n<!--\/aether-materials-->(?=[ \t]*$)/

function cleanBindingField(value: string): string {
  return value.replace(/\r?\n+/gu, ' ').trim()
}

function splitTrailingRefFooter(message: string): { body: string; footer: string } {
  const match = REF_FOOTER_RE.exec(message)
  return match
    ? { body: message.slice(0, match.index), footer: message.slice(match.index) }
    : { body: message, footer: '' }
}

function locateTrailingMaterialBlock(body: string, minIndex = 0): { start: number; inner: string } | null {
  const match = TRAILING_MATERIAL_BLOCK_RE.exec(body)
  if (!match || match.index < minIndex) return null
  return { start: match.index, inner: match[1] }
}

/** Count frozen material lines appended by withMaterialBindings in a persisted message. */
export function countMaterialBindings(message: string): number {
  const { body } = splitTrailingRefFooter(message)
  const block = locateTrailingMaterialBlock(body)
  if (!block) return 0
  return block.inner.split(/\r?\n/u).filter(line => /^图\d+=/.test(line)).length
}

export function hasMaterialBindings(message: string): boolean {
  return countMaterialBindings(message) > 0
}

/** Remove only our generated trailing binding block when it does not overlap authored refs. */
export function stripTrailingMaterialBindings(body: string, minIndex = 0): string {
  const block = locateTrailingMaterialBlock(body, minIndex)
  return block ? body.slice(0, block.start) : body
}

/** Hide delimiter comments in rendered/copied history while keeping the frozen human-readable mapping. */
export function formatMaterialBindingsForDisplay(text: string): string {
  const block = locateTrailingMaterialBlock(text)
  if (!block) return text
  const prefix = text.slice(0, block.start)
  return prefix ? `${prefix}\n\n${block.inner}` : block.inner
}

/** Append model-facing image-number mappings after final attachment ordering, before any aether-refs footer. */
export function withMaterialBindings(message: string, files: readonly MaterialBindingAttachment[]): string {
  const lines: string[] = []
  let imageIndex = 0
  for (const file of files) {
    const mime = file.mime ?? file.type ?? ''
    if (!mime.startsWith('image/')) continue
    imageIndex += 1
    if (!file.material || !isMaterialReceipt(file.material)) continue
    const receipt = file.material
    const name = cleanBindingField(receipt.name)
    const kind = MATERIAL_KINDS[receipt.kind]
    const view = cleanBindingField(receipt.view)
    const description = cleanBindingField(receipt.description)
    const meta = [kind, `v${receipt.version}`, ...(view ? [view] : [])].join('，')
    lines.push(`图${imageIndex}=${name}（${meta}）${description ? `：${description}` : ''}`)
  }
  if (!lines.length) return message
  const { body, footer } = splitTrailingRefFooter(message)
  const cleanBody = stripTrailingMaterialBindings(body)
  const block = `${MATERIAL_BLOCK_START}\n${MATERIAL_BLOCK_HEADER}\n${lines.join('\n')}\n${MATERIAL_BLOCK_END}`
  const nextBody = cleanBody ? `${cleanBody}\n\n${block}` : block
  return `${nextBody}${footer}`
}

