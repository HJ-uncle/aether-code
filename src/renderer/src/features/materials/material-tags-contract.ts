export const MATERIAL_TAG_MAX_LENGTH = 24
export const MATERIAL_MAX_TAGS_PER_CARD = 12
export type MaterialTagKey = string & { readonly __materialTagKey: unique symbol }
export interface MaterialTags {
  readonly revision: number
  readonly labels: readonly string[]
  readonly keys: readonly MaterialTagKey[]
}
export interface MaterialTagCatalogue {
  readonly [cardId: string]: MaterialTags
}
export interface MaterialTagRecord {
  readonly labels: readonly string[]
  readonly keys: readonly MaterialTagKey[]
}
export function materialTagKey(raw: string): MaterialTagKey {
  return raw.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() as MaterialTagKey
}
export function normalizeMaterialTags(input: readonly string[]): MaterialTagRecord {
  const byKey = new Map<MaterialTagKey, string>()
  for (const raw of input) {
    if (typeof raw !== 'string') throw new Error('标签必须是文字。')
    const label = raw.normalize('NFKC').trim().replace(/\s+/gu, ' ')
    const key = materialTagKey(label)
    if (!key || [...label].length > MATERIAL_TAG_MAX_LENGTH || /[@\p{Cc}\p{Cf}]/u.test(label)) {
      throw new Error(`标签须为 1–${MATERIAL_TAG_MAX_LENGTH} 个字符，不能含 @、换行或不可见字符。`)
    }
    if (!byKey.has(key)) byKey.set(key, label)
  }
  if (byKey.size > MATERIAL_MAX_TAGS_PER_CARD) throw new Error(`每张素材卡最多添加 ${MATERIAL_MAX_TAGS_PER_CARD} 个标签。`)
  const sorted = [...byKey].sort(([a], [b]) => a.localeCompare(b))
  return Object.freeze({ labels: Object.freeze(sorted.map(([, label]) => label)), keys: Object.freeze(sorted.map(([key]) => key)) })
}
