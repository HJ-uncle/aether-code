import type { EngineFileChange } from '@shared/ipc'
import { sessionChangePathKey } from './file-changes'

type ReadChange = (sessionId: string, id: string) => Promise<EngineFileChange>

/** Projection IDs are not ledger IDs. Keep the projection's review metadata and
 * hydrate only the immutable endpoints, in the order supplied by the ledger. */
export async function resolveChangeContent(sessionId: string, change: EngineFileChange, read: ReadChange): Promise<EngineFileChange> {
  if (!change.deferredContent) return change
  if (!sessionId || change.sessionId && change.sessionId !== sessionId) throw new Error('修改记录不属于当前会话。')
  const ids = change.changeIds ?? [change.id]
  const firstId = ids[0], lastId = ids.at(-1)
  if (!firstId || !lastId) throw new Error('缺少原始修改记录。')
  const load = async (id: string): Promise<EngineFileChange> => {
    const result = await read(sessionId, id)
    if (result.sessionId && result.sessionId !== sessionId || result.id !== id || result.deferredContent ||
      sessionChangePathKey(result.path) !== sessionChangePathKey(change.path) ||
      !(result.oldContent === null || typeof result.oldContent === 'string') ||
      !(result.newContent === null || typeof result.newContent === 'string')) throw new Error('返回的修改记录不完整或与当前文件不符。')
    return result
  }
  const start = load(firstId)
  const [first, last] = await Promise.all([start, firstId === lastId ? start : load(lastId)])
  if (last.kind !== change.kind || change.oldHash && change.oldHash !== first.oldHash || change.newHash && change.newHash !== last.newHash) {
    throw new Error('修改版本不一致，请刷新记录。')
  }
  return { ...change, deferredContent: false, oldContent: first.oldContent, newContent: last.newContent,
    oldHash: change.oldHash ?? first.oldHash, isNew: change.isNew ?? first.isNew,
    truncated: change.truncated || first.truncated || last.truncated }
}

/** One subscription per selected diff. Unmounting or switching selection
 * invalidates both successful and failed responses, including same-ID rows. */
export function watchChangeContent(sessionId: string, change: EngineFileChange, read: ReadChange,
  receive: (value?: EngineFileChange) => void): () => void {
  let active = true
  const finish = (value?: EngineFileChange): void => { if (active) receive(value) }
  void resolveChangeContent(sessionId, change, read).then(finish, () => finish())
  return () => { active = false }
}
