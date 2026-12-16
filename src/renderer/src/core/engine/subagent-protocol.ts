// Only match producer envelopes at the start of an assistant segment. Ordinary
// JSON, user input and quoted examples must survive replay and continuation.
const headers = ['[子代理最终结果；来源为子代理', '[依赖条件事件；以下为任务状态数据', '[子任务状态] {"runId":', '[结果完整性] {"resultRef":"subagent-result:']

export function isSubagentProtocol(text: string, streaming = false): boolean {
  const start = text.trimStart()
  if (!start.startsWith('[')) return false
  return headers.some(header => start.startsWith(header) || streaming && header.startsWith(start))
}
