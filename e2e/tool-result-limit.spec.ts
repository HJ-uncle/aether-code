/** Bounded tool-result normalization prevents oversized media payloads exhausting renderer memory,
 * while complete image receipts must survive normalization and render as images, not truncated Base64. */
import { expect, test } from '@playwright/test'
import { boundedToolResultJson, boundedToolResultText, TOOL_RESULT_IMAGE_CHAR_LIMIT, TOOL_RESULT_TEXT_LIMIT } from '../src/shared/tool-result-limit'
import { normalizeTool } from '../src/renderer/src/core/engine/chat-history'
import { parseToolResult } from '../src/renderer/src/features/conversation/shared/tool-result'

/** PNG signature + zero padding: passes the parser's raster-prefix check without a real encoder. */
function oversizedPngDataUrl(rawBytes: number): string {
  const bytes = Buffer.alloc(rawBytes)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  return 'data:image/png;base64,' + bytes.toString('base64')
}

test('oversized tool result text and objects stay bounded', () => {
  const giant = 'x'.repeat(TOOL_RESULT_TEXT_LIMIT * 2)
  const text = boundedToolResultText(giant)
  expect(text.length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT + 40)
  expect(text).toContain('内容过长，已省略')

  const json = boundedToolResultJson({ video: giant, rows: Array.from({ length: 100 }, (_, index) => index) })
  expect(json.length).toBeLessThan(TOOL_RESULT_TEXT_LIMIT + 40)
  expect(json).toContain('内容过长，已省略')
})

test('tool normalization and display parsing do not retain a giant video payload', () => {
  const giant = 'data:video/mp4;base64,' + 'A'.repeat(TOOL_RESULT_TEXT_LIMIT * 2)
  const normalized = normalizeTool({ output: giant })
  expect(normalized.result?.length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT + 40)

  const parsed = parseToolResult(giant)
  expect(parsed.text.length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT + 40)
  expect(parsed.text).toContain('内容过长，已省略')
})

test('read_file 图片回执超过散文预算时仍完整保留并解析为图片', () => {
  // 56KB 级截图的 Base64 回执轻松超过 64KiB 散文预算；修复前会被截半成无法渲染的 JSON 碎片。
  const dataUrl = oversizedPngDataUrl(96 * 1024)
  expect(dataUrl.length).toBeGreaterThan(TOOL_RESULT_TEXT_LIMIT)
  const receipt = JSON.stringify({ filename: 'shot.png', mimeType: 'image/png', size: 96 * 1024, dataUrl })

  const normalized = normalizeTool({ id: 'call-img', name: 'read_file', output: receipt })
  expect(normalized.result).toContain(dataUrl)

  const parsed = parseToolResult(normalized.result)
  expect(parsed.images).toHaveLength(1)
  expect(parsed.images[0].src).toBe(dataUrl)
  expect(parsed.text).toContain('[图片 1]')
  expect(parsed.text).not.toContain('iVBORw0KGgo')
  expect(parsed.text.length).toBeLessThan(2000)
})

test('对象形式回执的图片字段保留，超长散文仍被裁剪', () => {
  const dataUrl = oversizedPngDataUrl(96 * 1024)
  const json = boundedToolResultJson({ dataUrl, prose: 'x'.repeat(TOOL_RESULT_TEXT_LIMIT * 2) })
  expect(json).toContain(dataUrl)
  expect(json).toContain('内容过长，已省略')
  expect(json.length).toBeLessThan(dataUrl.length + TOOL_RESULT_TEXT_LIMIT + 200)

  const parsed = parseToolResult({ mimeType: 'image/png', dataUrl, prose: 'y'.repeat(TOOL_RESULT_TEXT_LIMIT * 2) })
  expect(parsed.images).toHaveLength(1)
  expect(parsed.images[0].src).toBe(dataUrl)
  expect(parsed.text).toContain('[图片 1]')
  expect(parsed.text.length).toBeLessThan(dataUrl.length)
})

test('超出图片预算的载荷被如实告知，不保留半截 Base64', () => {
  const oversized = 'data:image/png;base64,' + 'A'.repeat(TOOL_RESULT_IMAGE_CHAR_LIMIT)
  const parsed = parseToolResult({ mimeType: 'image/png', dataUrl: oversized })
  expect(parsed.images).toHaveLength(0)
  expect(parsed.text).toContain('图片超出大小上限')
  expect(parsed.text.length).toBeLessThan(2000)
})
