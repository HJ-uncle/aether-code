import { mediaAspectPair, sameMediaRatio, type MediaPair as Pair } from '../../../../shared/media-resolution'

export { readMediaResolutionDraft, type MediaResolutionDraft } from '../../../../shared/media-resolution'

export const MEDIA_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '5:4', '4:5', '2:1', '1:2'] as const
const TIERS = [1024n, 2048n, 3072n, 4096n]

export interface ResolutionPreset {
  value: string
  label: string
  note?: string
}

const EXTRA_PIXEL_PRESETS = [
  { pixels: [1536n, 1024n], tier: '1.5K' },
  { pixels: [1024n, 1536n], tier: '1.5K' },
  { pixels: [3840n, 2160n], tier: '4K' },
  { pixels: [2160n, 3840n], tier: '4K' }
] satisfies { pixels: Pair; tier: string }[]

function pixelPreset(pixels: Pair, tier: string): ResolutionPreset {
  const value = pixels.join('x')
  return { value, label: value, note: tier }
}

function tierPresets([width, height]: Pair): ResolutionPreset[] {
  let divisor = width
  let remainder = height
  while (remainder) [divisor, remainder] = [remainder, divisor % remainder]
  const w = width / divisor
  const h = height / divisor
  const edge = w > h ? w : h
  let lastScale = 0n
  return TIERS.flatMap((target, index) => {
    const fit = target / edge
    const scale = fit >= 2n ? fit - fit % 2n : fit
    if (scale <= lastScale) return []
    lastScale = scale
    return [pixelPreset([w * scale, h * scale], `${index + 1}K`)]
  })
}

export function mediaPixelPresets(aspectRatio: string): ResolutionPreset[] {
  const ratio = mediaAspectPair(aspectRatio.trim())
  const extra = EXTRA_PIXEL_PRESETS.filter(({ pixels }) => !ratio || sameMediaRatio(pixels, ratio))
    .map(({ pixels, tier }) => pixelPreset(pixels, tier))
  const ratios: Pair[] = ratio ? [ratio] : [[1n, 1n], [16n, 9n], [9n, 16n]]
  const presets = [...ratios.flatMap(tierPresets), ...extra]
  return [...new Map(presets.map(preset => [preset.value, preset])).values()]
}
