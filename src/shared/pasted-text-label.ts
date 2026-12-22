const titleCharacters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const MAX_LABEL_CHARACTERS = 24
const FOLDED_TEXT_PREFIXES: Record<string, string> = {
  粘贴的文本: '粘贴文本',
  备忘录文本: '备忘录'
}

/** Existing drafts retain only the generated filename, so keep this recognition
 * narrow and share it with queue merging to avoid losing the readable label. */
export function pastedTextLabel(name: string, mime: string): string | null {
  if (mime.split(';', 1)[0].trim().toLowerCase() !== 'text/plain') return null
  const match = /^(粘贴的文本|备忘录文本)(?:-([^\\/:*?"<>|\r\n-]+))?\.txt$/u.exec(name)
  if (!match || match[0] !== name) return null
  const kind = FOLDED_TEXT_PREFIXES[match[1]]
  const title = match[2]
  if (!title) return kind
  if (title.trim() !== title) return null
  // Grapheme boundaries also preserve skin tones and joined emoji sequences.
  const characters = [...titleCharacters.segment(title)].map(part => part.segment)
  if (characters.length > 48) return null
  const excerpt = characters.slice(0, MAX_LABEL_CHARACTERS).join('')
  return `${kind} · ${excerpt}${characters.length > MAX_LABEL_CHARACTERS ? '…' : ''}`
}
