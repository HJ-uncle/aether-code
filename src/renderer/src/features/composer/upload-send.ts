import { useLayoutEffect, useRef, useState } from 'react'

type Upload = { id: string; status: string }
type Attachment = { path: string; attachmentId?: string }
type Snapshot = { draft: string; ids: Set<string>; existing: string[] }

const key = (file: Attachment): string => JSON.stringify([file.attachmentId, file.path])

export function uploadSendState(snapshot: Snapshot, draft: string, uploads: readonly Upload[], files: readonly Attachment[]): 'cancel' | 'wait' | 'send' {
  const { ids, existing } = snapshot
  if (draft !== snapshot.draft || uploads.some(item => item.status === 'failed' || !ids.has(item.id))) return 'cancel'
  // A receipt can appear one render before the queue drops its pending card.
  const remaining = new Set(ids)
  let index = 0
  for (const file of files) {
    if (file.attachmentId && remaining.delete(file.attachmentId)) continue
    if (key(file) !== existing[index++]) return 'cancel'
  }
  if (index !== existing.length) return 'cancel'
  for (const item of uploads) remaining.delete(item.id)
  if (remaining.size) return 'cancel'
  return uploads.length ? 'wait' : 'send'
}

export function useUploadSend(eligible: boolean, uploads: readonly Upload[], files: readonly Attachment[], draftKey: () => string, submit: () => void) {
  const intent = useRef<Snapshot | null>(null)
  const [waiting, setWaiting] = useState(false)
  const cancel = (): void => {
    if (!intent.current) return
    intent.current = null
    setWaiting(false)
  }
  const enter = (): void => {
    if (intent.current) return
    if (!eligible || !uploads.length || uploads.some(item => item.status === 'failed')) return submit()
    const ids = new Set(uploads.map(item => item.id))
    intent.current = { draft: draftKey(), ids, existing: files.filter(file => !file.attachmentId || !ids.has(file.attachmentId)).map(key) }
    setWaiting(true)
  }
  useLayoutEffect(() => {
    if (!intent.current) return
    const action = eligible ? uploadSendState(intent.current, draftKey(), uploads, files) : 'cancel'
    if (action === 'wait') return
    cancel()
    if (action === 'send') submit()
  })
  return { waiting, cancel, enter }
}
