import { useMemo, useState, type JSX } from 'react'
import type { EngineProcessDetail, EngineProcessTreeSnapshot } from '@shared/engine-diagnostics'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { formatResourceBytes, formatResourcePercent } from './engine-resource-presentation'
import { compareProcessValues, nextProcessSort, type ProcessSort, type ProcessSortKey } from './monitor-series'

const PROCESS_ROWS_LIMIT = 3
const PROCESS_COLLECTION_LIMIT = 24
const COLUMNS: ReadonlyArray<{ key: ProcessSortKey; label: string }> = [
  { key: 'name', label: '进程' },
  { key: 'cpu', label: 'CPU' },
  { key: 'rss', label: 'RSS' },
  { key: 'pid', label: 'PID' },
  { key: 'age', label: '运行时长' }
]

function processName(command: string, fallback: string): string {
  return command.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || fallback
}

function formatProcessAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return '—'
  const seconds = Math.floor(ageMs / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

export function EngineProcessTable({ processTree, collecting }: {
  processTree: EngineProcessTreeSnapshot | undefined
  collecting: boolean
}): JSX.Element {
  const [sort, setSort] = useState<ProcessSort | null>(null)
  const [expanded, setExpanded] = useState(false)
  const rows = useMemo(() => {
    if (!processTree || processTree.state !== 'available') return []
    const indexed = processTree.processes.slice(0, PROCESS_COLLECTION_LIMIT).map((process, index) => ({ process, index }))
    if (!sort) return indexed
    return indexed.sort((a, b) => {
      const first = a.process, second = b.process
      const values: Record<ProcessSortKey, number | string | null> = {
        name: processName(first.command, first.name), cpu: first.cpu.percent,
        rss: first.memory.rssBytes, pid: first.pid, age: first.ageMs
      }
      const other: Record<ProcessSortKey, number | string | null> = {
        name: processName(second.command, second.name), cpu: second.cpu.percent,
        rss: second.memory.rssBytes, pid: second.pid, age: second.ageMs
      }
      return compareProcessValues(values[sort.key], other[sort.key], sort.direction) || a.index - b.index
    })
  }, [processTree, sort])
  const visible = expanded ? rows : rows.slice(0, PROCESS_ROWS_LIMIT)
  const activeLabel = sort ? `按${COLUMNS.find(column => column.key === sort.key)?.label}${sort.direction === 'asc' ? '升序' : '降序'}` : ''
  return <section className="engine-panel engine-processes" aria-label="引擎进程树">
    <header className="engine-panel__heading">
      <h2>进程</h2>
      <p>{processTree?.state === 'available' ? `引擎主进程及其真实后代 · ${processTree.totals.count} 个进程${activeLabel ? ` · ${activeLabel}` : ''}` : '引擎主进程及其真实后代'}</p>
    </header>
    {processTree?.state !== 'available' ? <div className="engine-resource__storage-note">{processTree?.reason ? <ErrorText message={processTree.reason} fallback="暂时无法读取进程信息。" /> : collecting ? '正在读取进程…' : '尚无进程样本。'}</div> : <>
      <div className="engine-processes__table-wrap" data-scroll-axis="x">
        <table className="engine-processes__table">
          <caption className="sr-only">引擎进程资源明细，默认显示前三项</caption>
          <thead><tr>{COLUMNS.map(column => <th key={column.key} scope="col" aria-sort={sort?.key === column.key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
            <button type="button" aria-label={`按${column.label}排序`} onClick={() => setSort(current => nextProcessSort(current, column.key))}>
              {column.label}<span aria-hidden="true">{sort?.key === column.key ? <Icon name={sort.direction === 'asc' ? 'chevron-up' : 'chevron-down'} size={12} /> : null}</span>
            </button>
          </th>)}</tr></thead>
          <tbody>{visible.map(({ process }: { process: EngineProcessDetail; index: number }) => <tr key={`${process.pid}:${process.kind}`}>
            <th scope="row"><span className="engine-processes__name" style={{ paddingInlineStart: `${Math.min(process.depth, 6) * 12}px` }} title={process.command}>
              <span className="engine-processes__mark" data-kind={process.kind} aria-hidden="true" />
              {processName(process.command, process.name)}
            </span></th>
            <td>{process.cpu.percent === null ? '需再次采样' : formatResourcePercent(process.cpu.percent)}</td>
            <td>{formatResourceBytes(process.memory.rssBytes)}</td>
            <td>{process.pid}</td>
            <td>{formatProcessAge(process.ageMs)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {rows.length > PROCESS_ROWS_LIMIT ? <button type="button" className="engine-processes__more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        {expanded ? `收起 · 仅显示前 ${PROCESS_ROWS_LIMIT} 项` : `展开其余 ${rows.length - PROCESS_ROWS_LIMIT} 项`}
      </button> : null}
      {processTree.partial || processTree.processes.length > PROCESS_COLLECTION_LIMIT ? <p className="engine-resource__storage-note">进程树受系统权限或数量预算限制，当前仅展示可确认的部分。</p> : null}
    </>}
  </section>
}
