/** Pure unit coverage for scripts/diagnostics/analyze-cache-diagnostics.mjs:
 * separates tool-definition changes, old history rewrites, usage reporting gaps,
 * and clean-prefix explicit-zero misses without launching Electron or an engine. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from '@playwright/test'

const analyzerScript = resolve(__dirname, '../scripts/diagnostics/analyze-cache-diagnostics.mjs')
async function loadAnalyzer() {
  return await import(pathToFileURL(analyzerScript).href) as {
    parseCacheDiagnosticsJsonl: (text: string) => { records: Array<Record<string, unknown>>; malformedLines: number }
    analyzeCacheDiagnosticsRecords: (records: Array<Record<string, unknown>>, opts?: { actorFilter?: string }) => any
    formatReport: (report: any, opts?: { details?: boolean }) => string
  }
}

test('逐次成本区分估算、缓存和中断，不将缺失当作零', async () => {
  const { analyzeCacheDiagnosticsRecords, formatReport } = await loadAnalyzer()
  const report = analyzeCacheDiagnosticsRecords([
    { ...makeRecord(), outcome: 'succeeded', usage: { normalized: { promptTokens: 100, completionTokens: 5, cacheHitTokens: 80 } } },
    { ...makeRecord(), outcome: 'failed', usage: { estimatedInputTokens: 99 } }
  ])
  expect(report.timeline[0]).toMatchObject({ totalTokens: 105, nonHitInputTokens: 20, usageIncomplete: false })
  expect(report.timeline[1]).toMatchObject({ totalTokens: null, nonHitInputTokens: null, usageIncomplete: true })
  expect(formatReport(report, { details: true })).toContain('estimateIn=99')
})

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    recordedAtMs: 1_700_000_000_000,
    startedAtMs: 1_700_000_000_000,
    durationMs: 120,
    attemptAlias: 'att-1',
    logicalRequestAlias: 'lr-1',
    retryIndex: 0,
    isRetry: false,
    outcome: 'succeeded',
    actor: 'main',
    requestKind: 'normal',
    requestStage: 'normal',
    logicalStep: 0,
    rootRunAlias: 'root-1',
    turnAlias: 'turn-1',
    sessionAlias: 'sess-1',
    subagentRunAlias: null,
    protocol: 'openai-chat',
    provider: 'openai',
    model: 'gpt-6.2-sol',
    responseModel: 'gpt-6.2-sol',
    providerRequestAlias: 'pr-1',
    routeAlias: 'route-1',
    stream: true,
    wire: {
      systemPresent: true,
      systemFingerprint: 'sys-1',
      systemCharCount: 4000,
      toolsCount: 18,
      toolsFingerprint: 'tools-1',
      toolNamesFingerprint: 'tnames-1',
      wireMessageCount: 5,
      historyBlockCount: 3,
      historyFingerprint: 'hist-1',
      dynamicTailPresent: true,
      dynamicTailFingerprint: 'tail-1',
      dynamicTailCharCount: 200,
      assistantPrefixPresent: false,
      cacheControlCount: 0,
      cacheControlLocations: { topLevel: 0, system: 0, tools: 0, messages: 0 },
      promptCacheKeyPresent: false,
      promptCacheKeyAlias: null,
      promptCacheRetention: null,
      previousResponseIdPresent: false,
      storeFlag: null,
      thinkingWirePresent: false,
      reasoningEffort: null,
      maxOutputTokens: 4096,
      prefixFingerprint: 'pfx-1',
    },
    diff: {
      prevAttemptAlias: null,
      routeChanged: null,
      systemChanged: null,
      toolsChanged: null,
      toolSetOrOrderChanged: null,
      prevHistoryBlockCount: null,
      commonHistoryPrefixBlocks: null,
      firstHistoryDiffIndex: null,
      historyBlocksAdded: null,
      historyBlocksRemovedOrChanged: null,
      historyPrefixStatus: 'initial',
      dynamicTailChanged: null,
      cacheConfigChanged: null,
      wireOptionsChanged: null,
      prefixInvalidatedBy: [],
    },
    usage: {
      estimatedInputTokens: 1000,
      inputIncludesCacheRead: true,
      rawSource: 'provider_reported',
      raw: {
        input: { state: 'reported_nonzero', value: 1000, field: 'prompt_tokens' },
        output: { state: 'reported_nonzero', value: 20, field: 'completion_tokens' },
        cacheRead: { state: 'reported_zero', value: 0, field: 'prompt_tokens_details.cached_tokens' },
        cacheWrite: { state: 'absent', value: null, field: null },
        providerCacheMiss: { state: 'absent', value: null, field: null },
        reasoning: { state: 'absent', value: null, field: null },
      },
      normalized: {
        present: true,
        unknown: false,
        promptTokens: 1000,
        completionTokens: 20,
        cacheHitTokens: 0,
        cacheWriteTokens: null,
        cacheMissTokens: null,
        reasoningTokens: null,
      },
    },
    ...overrides,
  }
}

test('separates tools_changed, history_rewritten, usage_reporting gaps, and clean-prefix hits by actor', async () => {
  const { analyzeCacheDiagnosticsRecords, formatReport, parseCacheDiagnosticsJsonl } = await loadAnalyzer()
  const records = [
    // Main #1: initial
    makeRecord({ attemptAlias: 'm-1', logicalStep: 0 }),
    // Main #2: tools_changed (load_tools), explicit 0 cache read
    makeRecord({
      attemptAlias: 'm-2',
      logicalStep: 1,
      wire: { ...makeRecord().wire, toolsCount: 20, toolsFingerprint: 'tools-2' },
      diff: {
        ...makeRecord().diff,
        prevAttemptAlias: 'm-1',
        routeChanged: false,
        systemChanged: false,
        toolsChanged: true,
        toolSetOrOrderChanged: true,
        prevHistoryBlockCount: 3,
        commonHistoryPrefixBlocks: 3,
        firstHistoryDiffIndex: null,
        historyBlocksAdded: 2,
        historyBlocksRemovedOrChanged: 0,
        historyPrefixStatus: 'appended',
        dynamicTailChanged: true,
        cacheConfigChanged: false,
        wireOptionsChanged: false,
        prefixInvalidatedBy: ['tools_changed'],
      },
      usage: {
        ...makeRecord().usage,
        raw: {
          ...makeRecord().usage.raw,
          input: { state: 'reported_nonzero', value: 2000, field: 'prompt_tokens' },
          cacheRead: { state: 'reported_zero', value: 0, field: 'prompt_tokens_details.cached_tokens' },
        },
        normalized: { ...makeRecord().usage.normalized, promptTokens: 2000, cacheHitTokens: 0 },
      },
    }),
    // Main #3: history_rewritten at index 1, cacheRead field absent
    makeRecord({
      attemptAlias: 'm-3',
      logicalStep: 2,
      diff: {
        ...makeRecord().diff,
        prevAttemptAlias: 'm-2',
        routeChanged: false,
        systemChanged: false,
        toolsChanged: false,
        toolSetOrOrderChanged: false,
        prevHistoryBlockCount: 5,
        commonHistoryPrefixBlocks: 1,
        firstHistoryDiffIndex: 1,
        historyBlocksAdded: 4,
        historyBlocksRemovedOrChanged: 4,
        historyPrefixStatus: 'rewritten',
        dynamicTailChanged: true,
        cacheConfigChanged: false,
        wireOptionsChanged: false,
        prefixInvalidatedBy: ['history_rewritten'],
      },
      usage: {
        ...makeRecord().usage,
        raw: {
          ...makeRecord().usage.raw,
          input: { state: 'reported_nonzero', value: 3000, field: 'prompt_tokens' },
          cacheRead: { state: 'absent', value: null, field: null },
        },
        normalized: { ...makeRecord().usage.normalized, promptTokens: 3000, cacheHitTokens: null },
      },
    }),
    // Subagent #1 + #2: clean append with 90% cache hit
    makeRecord({
      attemptAlias: 's-1',
      actor: 'subagent',
      subagentRunAlias: 'sub-a',
      logicalStep: 0,
      usage: {
        ...makeRecord().usage,
        raw: {
          ...makeRecord().usage.raw,
          input: { state: 'reported_nonzero', value: 1000, field: 'prompt_tokens' },
          cacheRead: { state: 'reported_nonzero', value: 800, field: 'prompt_tokens_details.cached_tokens' },
        },
        normalized: { ...makeRecord().usage.normalized, promptTokens: 1000, cacheHitTokens: 800 },
      },
    }),
    makeRecord({
      attemptAlias: 's-2',
      actor: 'subagent',
      subagentRunAlias: 'sub-a',
      logicalStep: 1,
      diff: {
        ...makeRecord().diff,
        prevAttemptAlias: 's-1',
        routeChanged: false,
        systemChanged: false,
        toolsChanged: false,
        toolSetOrOrderChanged: false,
        prevHistoryBlockCount: 3,
        commonHistoryPrefixBlocks: 3,
        firstHistoryDiffIndex: null,
        historyBlocksAdded: 2,
        historyBlocksRemovedOrChanged: 0,
        historyPrefixStatus: 'appended',
        dynamicTailChanged: true,
        cacheConfigChanged: false,
        wireOptionsChanged: false,
        prefixInvalidatedBy: [],
      },
      usage: {
        ...makeRecord().usage,
        raw: {
          ...makeRecord().usage.raw,
          input: { state: 'reported_nonzero', value: 3000, field: 'prompt_tokens' },
          cacheRead: { state: 'reported_nonzero', value: 2800, field: 'prompt_tokens_details.cached_tokens' },
        },
        normalized: { ...makeRecord().usage.normalized, promptTokens: 3000, cacheHitTokens: 2800 },
      },
    }),
  ]

  const jsonl = `${records.map(r => JSON.stringify(r)).join('\n')}\nnot-json\n`
  const parsed = parseCacheDiagnosticsJsonl(jsonl)
  expect(parsed.records).toHaveLength(5)
  expect(parsed.malformedLines).toBe(1)

  const report = analyzeCacheDiagnosticsRecords(parsed.records)
  expect(report.byActor.main.totalInputTokens).toBe(6000)
  expect(report.byActor.main.absentCacheReadInputTokens).toBe(3000)
  expect(report.byActor.main.cacheReadFieldCoveragePct).toBe(50)
  expect(report.byActor.main.prefixEvents.tools_changed).toBe(1)
  expect(report.byActor.main.prefixEvents.history_rewritten).toBe(1)
  expect(report.byActor.main.rewrittenFirstDiffIndices).toEqual([1])

  const mainCategories = report.diagnosesByActor.main.map((d: { category: string }) => d.category)
  expect(mainCategories).toContain('usage_reporting')
  expect(mainCategories).toContain('tools_changed')
  expect(mainCategories).toContain('history_rewritten')

  expect(report.byActor.subagent.overallCacheHitRatePct).toBe(90)
  expect(report.diagnosesByActor.subagent).toEqual([])

  const text = formatReport(report, { details: true })
  expect(text).toContain('[actor=main]')
  expect(text).toContain('[actor=subagent]')
  expect(text).toContain('prefix=rewritten@1')
})

test('flags clean-prefix explicit-zero cache hits separately from missing usage fields', async () => {
  const { analyzeCacheDiagnosticsRecords } = await loadAnalyzer()
  const records = [
    makeRecord({ attemptAlias: 'c-1', logicalStep: 0 }),
    makeRecord({
      attemptAlias: 'c-2',
      logicalStep: 1,
      diff: {
        ...makeRecord().diff,
        prevAttemptAlias: 'c-1',
        routeChanged: false,
        systemChanged: false,
        toolsChanged: false,
        toolSetOrOrderChanged: false,
        prevHistoryBlockCount: 3,
        commonHistoryPrefixBlocks: 3,
        firstHistoryDiffIndex: null,
        historyBlocksAdded: 2,
        historyBlocksRemovedOrChanged: 0,
        historyPrefixStatus: 'appended',
        dynamicTailChanged: true,
        cacheConfigChanged: false,
        wireOptionsChanged: false,
        prefixInvalidatedBy: [],
      },
      usage: {
        ...makeRecord().usage,
        raw: {
          ...makeRecord().usage.raw,
          input: { state: 'reported_nonzero', value: 4000, field: 'prompt_tokens' },
          cacheRead: { state: 'reported_zero', value: 0, field: 'prompt_tokens_details.cached_tokens' },
        },
        normalized: { ...makeRecord().usage.normalized, promptTokens: 4000, cacheHitTokens: 0 },
      },
    }),
  ]

  const report = analyzeCacheDiagnosticsRecords(records)
  expect(report.byActor.main.cleanPrefixZeroHitAttempts).toBe(1)
  expect(report.byActor.main.cacheReadStates.reported_zero).toBe(2)
  expect(report.byActor.main.cacheReadStates.absent).toBe(0)
  expect(report.diagnosesByActor.main.map((d: { category: string }) => d.category)).toEqual(['clean_prefix_zero_hit'])
})

test('CLI prints structured JSON and readable report from a JSONL capture file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aether-cache-cli-'))
  try {
    const file = join(dir, 'sample.jsonl')
    writeFileSync(file, `${JSON.stringify(makeRecord())}\n`, 'utf8')
    const jsonOut = execFileSync(process.execPath, [analyzerScript, file, '--json'], { encoding: 'utf8' })
    const parsed = JSON.parse(jsonOut)
    expect(parsed.totalRecords).toBe(1)
    expect(parsed.byActor.main.attempts).toBe(1)
    const textOut = execFileSync(process.execPath, [analyzerScript, file, '--details'], { encoding: 'utf8' })
    expect(textOut).toContain('Aether Cache Diagnostics Report (1 attempts)')
    expect(textOut).toContain('Per-attempt timeline')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
