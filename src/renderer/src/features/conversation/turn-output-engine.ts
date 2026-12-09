import { request } from '@renderer/core/engine/client'
import { normalizeTurnOutputMetrics, type TurnOutputMetrics as SyncedTurnOutputMetrics } from '@shared/turn-output'
import type { RootRun } from '@shared/root-run'
import type { TurnOutputMetrics } from './turn-output-contract'

/** Best-effort telemetry: an older engine or a failed measurement never fails chat. */
export async function submitTurnOutputMetrics(metrics: TurnOutputMetrics): Promise<TurnOutputMetrics> {
  const result = await request<{ run?: RootRun }>({
    method: 'PUT',
    path: `/chat/runs/${encodeURIComponent(metrics.runId ?? '')}/output-metrics`,
    query: { sessionId: metrics.sessionId },
    body: {
      metrics: {
        ...(metrics.firstOutputMs !== undefined ? { firstOutputMs: metrics.firstOutputMs } : {}),
        ...(metrics.sampleTokens !== undefined && metrics.sampleDurationMs !== undefined
          ? { sampleTokens: metrics.sampleTokens, sampleDurationMs: metrics.sampleDurationMs } : {}),
        measuredAt: metrics.measuredAt
      }
    }
  })
  if (!result.ok) throw new Error(result.message || '问答测量保存失败')
  const stored: SyncedTurnOutputMetrics | undefined = normalizeTurnOutputMetrics(result.data?.run?.outputMetrics)
  if (!stored) throw new Error('引擎未返回有效的问答测量')
  return { ...stored, source: metrics.source, sessionId: metrics.sessionId, turnId: metrics.turnId, runId: metrics.runId }
}
