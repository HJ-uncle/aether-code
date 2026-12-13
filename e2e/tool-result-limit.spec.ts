/** Bounded tool-result normalization prevents oversized media payloads exhausting renderer memory. */
import { expect, test } from '@playwright/test'
import { boundedToolResultJson, boundedToolResultText, TOOL_RESULT_TEXT_LIMIT } from '../src/shared/tool-result-limit'
import { normalizeTool } from '../src/renderer/src/core/engine/chat-history'
import { parseToolResult } from '../src/renderer/src/features/conversation/shared/tool-result'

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
