#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function pct(numerator, denominator) {
  if (!denominator || denominator <= 0) return null
  return Number(((numerator / denominator) * 100).toFixed(2))
}

function formatPct(value) {
  return value === null ? 'n/a' : `${value.toFixed(1)}%`
}

function formatTokens(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

function effectiveInputTokens(record) {
  const norm = finiteNumber(record?.usage?.normalized?.promptTokens)
  if (norm !== null) return norm
  const raw = record?.usage?.raw
  if (!raw) return null
  const rawInput = finiteNumber(raw.input?.value)
  if (rawInput === null) return null
  if (record?.usage?.inputIncludesCacheRead === false) {
    const read = finiteNumber(raw.cacheRead?.value) ?? 0
    const write = finiteNumber(raw.cacheWrite?.value) ?? 0
    return rawInput + read + write
  }
  return rawInput
}

function effectiveCacheReadTokens(record) {
  const rawState = record?.usage?.raw?.cacheRead?.state
  if (rawState === 'reported_nonzero' || rawState === 'reported_zero') {
    return finiteNumber(record.usage.raw.cacheRead.value)
  }
  if (rawState === 'absent') return null
  return finiteNumber(record?.usage?.normalized?.cacheHitTokens)
}

function cacheReadStateOf(record) {
  if (record?.usage?.rawSource !== 'provider_reported' || !record?.usage?.raw) {
    return 'missing_usage'
  }
  return record.usage.raw.cacheRead?.state ?? 'absent'
}

export function parseCacheDiagnosticsJsonl(text) {
  const records = []
  let malformedLines = 0
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && parsed.schemaVersion === 1) {
        records.push(parsed)
      } else {
        malformedLines += 1
      }
    } catch {
      malformedLines += 1
    }
  }
  return { records, malformedLines }
}

function emptyBucket() {
  return {
    attempts: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    retries: 0,
    protocols: new Set(),
    models: new Set(),
    cacheControlPresentAttempts: 0,
    promptCacheKeyPresentAttempts: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    reportedCacheInputTokens: 0,
    reportedCacheReadTokens: 0,
    absentCacheReadInputTokens: 0,
    missingUsageAttempts: 0,
    cacheReadStates: {
      reported_nonzero: 0,
      reported_zero: 0,
      absent: 0,
      missing_usage: 0,
    },
    followupAttempts: 0,
    prefixEvents: {
      route_changed: 0,
      system_changed: 0,
      tools_changed: 0,
      tool_set_or_order_changed: 0,
      history_rewritten: 0,
      cache_config_changed: 0,
      dynamic_tail_changed: 0,
      clean_prefix_appended_or_identical: 0,
    },
    followupInputTokensByCause: {
      tools_changed: 0,
      history_rewritten: 0,
      system_changed: 0,
      route_changed: 0,
      cache_config_changed: 0,
      clean_prefix_zero_hit: 0,
      clean_prefix_with_hit: 0,
      clean_prefix_absent_counter: 0,
    },
    cleanPrefixZeroHitAttempts: 0,
    cleanPrefixLowHitAttempts: 0,
    cleanPrefixAbsentCounterAttempts: 0,
    rewrittenFirstDiffIndices: [],
  }
}

function finalizeBucket(b) {
  return {
    attempts: b.attempts,
    succeeded: b.succeeded,
    failed: b.failed,
    cancelled: b.cancelled,
    retries: b.retries,
    protocols: [...b.protocols].sort(),
    models: [...b.models].sort(),
    cacheControlPresentAttempts: b.cacheControlPresentAttempts,
    promptCacheKeyPresentAttempts: b.promptCacheKeyPresentAttempts,
    totalInputTokens: b.totalInputTokens,
    totalOutputTokens: b.totalOutputTokens,
    totalCacheReadTokens: b.totalCacheReadTokens,
    totalCacheWriteTokens: b.totalCacheWriteTokens,
    overallCacheHitRatePct: pct(b.totalCacheReadTokens, b.totalInputTokens),
    reportedOnlyCacheHitRatePct: pct(b.reportedCacheReadTokens, b.reportedCacheInputTokens),
    cacheReadFieldCoveragePct: pct(b.reportedCacheInputTokens, b.totalInputTokens),
    absentCacheReadInputTokens: b.absentCacheReadInputTokens,
    missingUsageAttempts: b.missingUsageAttempts,
    cacheReadStates: { ...b.cacheReadStates },
    followupAttempts: b.followupAttempts,
    prefixEvents: { ...b.prefixEvents },
    followupInputTokensByCause: { ...b.followupInputTokensByCause },
    cleanPrefixZeroHitAttempts: b.cleanPrefixZeroHitAttempts,
    cleanPrefixLowHitAttempts: b.cleanPrefixLowHitAttempts,
    cleanPrefixAbsentCounterAttempts: b.cleanPrefixAbsentCounterAttempts,
    rewrittenFirstDiffIndices: b.rewrittenFirstDiffIndices,
  }
}

function diagnoseBucket(summary) {
  const findings = []
  if (summary.attempts === 0) return findings

  const totalInput = summary.totalInputTokens
  const absentShare = pct(summary.absentCacheReadInputTokens, totalInput)
  if (summary.cacheReadStates.absent > 0 || summary.missingUsageAttempts > 0) {
    const reportedRate = summary.reportedOnlyCacheHitRatePct
    const overallRate = summary.overallCacheHitRatePct
    const severity =
      (absentShare !== null && absentShare >= 25) || summary.missingUsageAttempts > 0
        ? 'high'
        : 'medium'
    findings.push({
      category: 'usage_reporting',
      severity,
      summary: `缓存读计数缺失/未上报：${summary.cacheReadStates.absent} 次缺省缓存字段、${summary.missingUsageAttempts} 次无 usage；缺省输入占比 ${formatPct(absentShare)}（全量命中率 ${formatPct(overallRate)} vs 仅已上报字段命中率 ${formatPct(reportedRate)}）。`,
    })
  }

  if (summary.prefixEvents.tools_changed > 0) {
    const tokenShare = pct(summary.followupInputTokensByCause.tools_changed, totalInput)
    findings.push({
      category: 'tools_changed',
      severity: tokenShare !== null && tokenShare >= 15 ? 'high' : 'medium',
      summary: `工具定义变化：${summary.prefixEvents.tools_changed} 次后续请求的有序工具定义指纹变化（其中集合/顺序变化 ${summary.prefixEvents.tool_set_or_order_changed} 次），紧随其后的输入占 ${formatPct(tokenShare)}（${formatTokens(summary.followupInputTokensByCause.tools_changed)}）。`,
    })
  }

  if (summary.prefixEvents.history_rewritten > 0) {
    const tokenShare = pct(summary.followupInputTokensByCause.history_rewritten, totalInput)
    const minDiffIdx = summary.rewrittenFirstDiffIndices.length
      ? Math.min(...summary.rewrittenFirstDiffIndices)
      : null
    findings.push({
      category: 'history_rewritten',
      severity: tokenShare !== null && tokenShare >= 15 ? 'high' : 'medium',
      summary: `旧历史前缀改写：${summary.prefixEvents.history_rewritten} 次后续请求在历史块中间出现分歧（最早分歧下标=${minDiffIdx}），紧随其后的输入占 ${formatPct(tokenShare)}（${formatTokens(summary.followupInputTokensByCause.history_rewritten)}）。`,
    })
  }

  if (summary.prefixEvents.system_changed > 0) {
    const tokenShare = pct(summary.followupInputTokensByCause.system_changed, totalInput)
    findings.push({
      category: 'system_changed',
      severity: tokenShare !== null && tokenShare >= 15 ? 'high' : 'medium',
      summary: `系统提示变化：${summary.prefixEvents.system_changed} 次后续请求 system/instructions 指纹变化，影响输入 ${formatPct(tokenShare)}（${formatTokens(summary.followupInputTokensByCause.system_changed)}）。`,
    })
  }

  if (summary.prefixEvents.route_changed > 0 || summary.prefixEvents.cache_config_changed > 0) {
    findings.push({
      category: 'route_or_cache_config_changed',
      severity: 'medium',
      summary: `路由或缓存参数变化：route 变化 ${summary.prefixEvents.route_changed} 次，cache_control/prompt_cache_key 配置变化 ${summary.prefixEvents.cache_config_changed} 次。`,
    })
  }

  if (summary.cleanPrefixZeroHitAttempts > 0) {
    const tokenShare = pct(summary.followupInputTokensByCause.clean_prefix_zero_hit, totalInput)
    findings.push({
      category: 'clean_prefix_zero_hit',
      severity: tokenShare !== null && tokenShare >= 15 ? 'high' : 'medium',
      summary: `前缀未变但供应商显式回报 0 命中：${summary.cleanPrefixZeroHitAttempts} 次洁净追加/相同前缀请求回报 cacheRead=0（占输入 ${formatPct(tokenShare)}，${formatTokens(summary.followupInputTokensByCause.clean_prefix_zero_hit)}）；需核查上游缓存策略、TTL、cache_control 断点（当前出现 ${summary.cacheControlPresentAttempts}/${summary.attempts} 次）或 prompt_cache_key（${summary.promptCacheKeyPresentAttempts}/${summary.attempts} 次）。`,
    })
  }

  return findings
}

export function analyzeCacheDiagnosticsRecords(records, { actorFilter } = {}) {
  const filtered = actorFilter ? records.filter((r) => r.actor === actorFilter) : records
  const buckets = new Map()

  const addToBucket = (key, record) => {
    let b = buckets.get(key)
    if (!b) {
      b = emptyBucket()
      buckets.set(key, b)
    }
    b.attempts += 1
    if (record.outcome === 'succeeded') b.succeeded += 1
    else if (record.outcome === 'cancelled') b.cancelled += 1
    else b.failed += 1
    if (record.isRetry) b.retries += 1
    if (record.protocol) b.protocols.add(record.protocol)
    if (record.model) b.models.add(record.model)
    if ((record.wire?.cacheControlCount ?? 0) > 0) b.cacheControlPresentAttempts += 1
    if (record.wire?.promptCacheKeyPresent) b.promptCacheKeyPresentAttempts += 1

    const input = effectiveInputTokens(record) ?? 0
    const output = finiteNumber(record?.usage?.normalized?.completionTokens)
      ?? finiteNumber(record?.usage?.raw?.output?.value)
      ?? 0
    const cacheRead = effectiveCacheReadTokens(record)
    const cacheWrite = finiteNumber(record?.usage?.raw?.cacheWrite?.value)
      ?? finiteNumber(record?.usage?.normalized?.cacheWriteTokens)
      ?? 0
    const readState = cacheReadStateOf(record)

    b.totalInputTokens += input
    b.totalOutputTokens += output
    b.totalCacheWriteTokens += cacheWrite
    if (readState in b.cacheReadStates) b.cacheReadStates[readState] += 1
    if (readState === 'missing_usage') b.missingUsageAttempts += 1

    if (cacheRead !== null) {
      const capped = input > 0 ? Math.min(cacheRead, input) : cacheRead
      b.totalCacheReadTokens += capped
      b.reportedCacheInputTokens += input
      b.reportedCacheReadTokens += capped
    } else if (readState === 'absent') {
      b.absentCacheReadInputTokens += input
    }

    const diff = record.diff
    if (diff && diff.historyPrefixStatus && diff.historyPrefixStatus !== 'initial') {
      b.followupAttempts += 1
      if (diff.routeChanged) {
        b.prefixEvents.route_changed += 1
        b.followupInputTokensByCause.route_changed += input
      }
      if (diff.systemChanged) {
        b.prefixEvents.system_changed += 1
        b.followupInputTokensByCause.system_changed += input
      }
      if (diff.toolsChanged) {
        b.prefixEvents.tools_changed += 1
        b.followupInputTokensByCause.tools_changed += input
      }
      if (diff.toolSetOrOrderChanged) b.prefixEvents.tool_set_or_order_changed += 1
      if (diff.historyPrefixStatus === 'rewritten') {
        b.prefixEvents.history_rewritten += 1
        b.followupInputTokensByCause.history_rewritten += input
        if (typeof diff.firstHistoryDiffIndex === 'number') {
          b.rewrittenFirstDiffIndices.push(diff.firstHistoryDiffIndex)
        }
      }
      if (diff.cacheConfigChanged) {
        b.prefixEvents.cache_config_changed += 1
        b.followupInputTokensByCause.cache_config_changed += input
      }
      if (diff.dynamicTailChanged) b.prefixEvents.dynamic_tail_changed += 1

      const invalidated = Array.isArray(diff.prefixInvalidatedBy) && diff.prefixInvalidatedBy.length > 0
      if (!invalidated) {
        b.prefixEvents.clean_prefix_appended_or_identical += 1
        if (readState === 'reported_zero') {
          b.cleanPrefixZeroHitAttempts += 1
          b.followupInputTokensByCause.clean_prefix_zero_hit += input
        } else if (readState === 'reported_nonzero') {
          b.followupInputTokensByCause.clean_prefix_with_hit += input
          if (input > 0 && (cacheRead ?? 0) / input < 0.25) {
            b.cleanPrefixLowHitAttempts += 1
          }
        } else {
          b.cleanPrefixAbsentCounterAttempts += 1
          b.followupInputTokensByCause.clean_prefix_absent_counter += input
        }
      }
    }
  }

  for (const record of filtered) {
    addToBucket('__all__', record)
    addToBucket(record.actor || 'unknown', record)
  }

  const byActor = {}
  const diagnosesByActor = {}
  for (const [key, bucket] of buckets.entries()) {
    if (key === '__all__') continue
    const summary = finalizeBucket(bucket)
    byActor[key] = summary
    diagnosesByActor[key] = diagnoseBucket(summary)
  }

  const overall = finalizeBucket(buckets.get('__all__') ?? emptyBucket())
  return {
    totalRecords: filtered.length,
    overall,
    byActor,
    diagnosesByActor,
    timeline: filtered.map((r, index) => {
      const input = effectiveInputTokens(r)
      const cacheRead = effectiveCacheReadTokens(r)
      const output = finiteNumber(r.usage?.normalized?.completionTokens) ?? finiteNumber(r.usage?.raw?.output?.value)
      return {
        index: index + 1,
        actor: r.actor,
        requestKind: r.requestKind,
        step: r.logicalStep,
        retryIndex: r.retryIndex,
        outcome: r.outcome,
        protocol: r.protocol,
        model: r.model,
        toolsCount: r.wire?.toolsCount ?? 0,
        historyBlocks: r.wire?.historyBlockCount ?? 0,
        dynamicTail: Boolean(r.wire?.dynamicTailPresent),
        cacheControlCount: r.wire?.cacheControlCount ?? 0,
        prefixStatus: r.diff?.historyPrefixStatus ?? 'initial',
        firstHistoryDiffIndex: r.diff?.firstHistoryDiffIndex ?? null,
        invalidatedBy: r.diff?.prefixInvalidatedBy ?? [],
        dynamicTailChanged: r.diff?.dynamicTailChanged ?? null,
        rootRunAlias: r.rootRunAlias ?? null,
        subagentRunAlias: r.subagentRunAlias ?? null,
        estimatedInputTokens: finiteNumber(r.usage?.estimatedInputTokens),
        usageIncomplete: Boolean(r.usage?.normalized?.unknown || input === null || output === null || r.outcome !== 'succeeded'),
        outputTokens: output,
        totalTokens: input === null || output === null ? null : input + output,
        nonHitInputTokens: input === null || cacheRead === null ? null : Math.max(0, input - cacheRead),
        cacheWriteTokens: finiteNumber(r.usage?.raw?.cacheWrite?.value) ?? finiteNumber(r.usage?.normalized?.cacheWriteTokens),
        inputTokens: input,
        cacheReadTokens: cacheRead,
        cacheReadState: cacheReadStateOf(r),
        hitRatePct: input !== null && cacheRead !== null ? pct(Math.min(cacheRead, input), input) : null,
      }
    }),
  }
}

export function formatReport(report, { details = false } = {}) {
  const lines = []
  lines.push(`=== Aether Cache Diagnostics Report (${report.totalRecords} attempts) ===`)
  if (report.totalRecords === 0) {
    lines.push('No valid schemaVersion=1 records found.')
    return lines.join('\n')
  }

  const actorOrder = ['main', 'subagent', 'compaction', 'memory_recall', 'memory_extraction', 'unknown']
  const actors = [
    ...actorOrder.filter((a) => report.byActor[a]),
    ...Object.keys(report.byActor).filter((a) => !actorOrder.includes(a)).sort(),
  ]

  for (const actor of actors) {
    const s = report.byActor[actor]
    lines.push('')
    lines.push(`[actor=${actor}] attempts=${s.attempts} (ok=${s.succeeded}, failed=${s.failed}, cancelled=${s.cancelled}, retries=${s.retries})`)
    lines.push(`  protocol=${s.protocols.join(',') || '-'} | models=${s.models.join(',') || '-'} | cache_control=${s.cacheControlPresentAttempts}/${s.attempts} | prompt_cache_key=${s.promptCacheKeyPresentAttempts}/${s.attempts}`)
    lines.push(`  input=${formatTokens(s.totalInputTokens)} | cacheRead=${formatTokens(s.totalCacheReadTokens)} | cacheWrite=${formatTokens(s.totalCacheWriteTokens)} | hit(all)=${formatPct(s.overallCacheHitRatePct)} | hit(reportedOnly)=${formatPct(s.reportedOnlyCacheHitRatePct)} | cacheFieldCoverage=${formatPct(s.cacheReadFieldCoveragePct)}`)
    lines.push(`  rawCacheReadStates: nonzero=${s.cacheReadStates.reported_nonzero}, explicitZero=${s.cacheReadStates.reported_zero}, absent=${s.cacheReadStates.absent}, missingUsage=${s.cacheReadStates.missing_usage}`)
    lines.push(`  followups=${s.followupAttempts}: clean=${s.prefixEvents.clean_prefix_appended_or_identical}, toolsChanged=${s.prefixEvents.tools_changed} (set/order=${s.prefixEvents.tool_set_or_order_changed}), historyRewritten=${s.prefixEvents.history_rewritten}, systemChanged=${s.prefixEvents.system_changed}, routeChanged=${s.prefixEvents.route_changed}, cacheCfgChanged=${s.prefixEvents.cache_config_changed}, dynamicTailChanged=${s.prefixEvents.dynamic_tail_changed}`)
    const findings = report.diagnosesByActor[actor] ?? []
    if (findings.length === 0) {
      lines.push('  diagnosis: 未观察到显著的前缀失效或缓存计数缺失。')
    } else {
      for (const f of findings) {
        lines.push(`  diagnosis [${f.severity.toUpperCase()}][${f.category}]: ${f.summary}`)
      }
    }
  }

  if (details) {
    lines.push('')
    lines.push('--- Per-attempt timeline ---')
    for (const row of report.timeline) {
      lines.push(`  #${row.index} root=${row.rootRunAlias ?? '-'} child=${row.subagentRunAlias ?? '-'} estimateIn=${row.estimatedInputTokens ?? '?'} nonHitIn=${row.nonHitInputTokens ?? '?'} cacheWrite=${row.cacheWriteTokens ?? '?'} out=${row.outputTokens ?? '?'} total=${row.totalTokens ?? '?'}${row.usageIncomplete ? ' (partial)' : ''}`)
      const inv = row.invalidatedBy.length ? row.invalidatedBy.join(',') : 'clean'
      const diffIdx = row.firstHistoryDiffIndex !== null ? `@${row.firstHistoryDiffIndex}` : ''
      lines.push(
        `#${String(row.index).padStart(3, '0')} actor=${row.actor} step=${row.step ?? '-'} retry=${row.retryIndex} ${row.outcome} `
        + `tools=${row.toolsCount} hist=${row.historyBlocks} prefix=${row.prefixStatus}${diffIdx} inv=[${inv}] tailChg=${row.dynamicTailChanged ?? '-'} `
        + `in=${row.inputTokens ?? '-'} read=${row.cacheReadTokens ?? '-'} (${row.cacheReadState}) hit=${formatPct(row.hitRatePct)}`,
      )
    }
  }

  return lines.join('\n')
}

function main() {
  const args = process.argv.slice(2)
  let filePath = null
  let asJson = false
  let details = false
  let actorFilter = null

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--json') asJson = true
    else if (arg === '--details') details = true
    else if (arg === '--actor' && args[i + 1]) {
      actorFilter = args[i + 1]
      i += 1
    } else if (!arg.startsWith('--') && !filePath) {
      filePath = arg
    }
  }

  if (!filePath) {
    console.error('Usage: node scripts/diagnostics/analyze-cache-diagnostics.mjs <diagnostics.jsonl> [--actor main|subagent|...] [--details] [--json]')
    process.exitCode = 1
    return
  }

  const raw = readFileSync(resolve(filePath), 'utf8')
  const { records, malformedLines } = parseCacheDiagnosticsJsonl(raw)
  const report = analyzeCacheDiagnosticsRecords(records, { actorFilter: actorFilter ?? undefined })
  if (asJson) {
    console.log(JSON.stringify({ malformedLines, ...report }, null, 2))
    return
  }
  console.log(formatReport(report, { details }))
  if (malformedLines > 0) {
    console.error(`\n[warn] Skipped ${malformedLines} malformed/unsupported line(s).`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
