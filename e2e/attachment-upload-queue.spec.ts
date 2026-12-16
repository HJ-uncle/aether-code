// Session isolation, ordered submission, recovery and cancellation without Electron.
import { expect, test } from '@playwright/test'
import { AttachmentUploadQueue, uploadFailure } from '../src/renderer/src/features/sessions/attachment-upload-queue'

const file = new File(['hello'], 'hello.txt')

test('附件队列：同会话串行，不同会话互不阻塞，失败可单独重试', async () => {
  const q = new AttachmentUploadQueue()
  const calls: string[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const a = q.add('a', null, file, 'first', async item => {
    calls.push(item.path)
    await held
    throw new Error('Resource is busy: workspace session; owner pid=123')
  })
  const b = q.add('a', null, file, 'second', async item => { calls.push(item.path) })
  await q.add('b', null, file, 'other', async item => { calls.push(item.path) })
  expect(calls).toEqual(['first', 'other'])
  release()
  await Promise.all([a, b])
  expect(calls).toEqual(['first', 'other', 'second'])
  expect(q.read()).toHaveLength(1)
  const [failed] = q.read()
  expect(failed.error).toContain('工作区暂时繁忙')
  expect(failed.error).not.toContain('pid')
  expect(failed.file).toBe(file)
  const retry = q.retry(failed.id, async item => { calls.push(item.path) })
  expect(q.retry(failed.id, async () => {})).toBeUndefined()
  await retry
  expect(calls).toEqual(['first', 'other', 'second', 'first'])
  expect(q.read()).toEqual([])
})

test('移除会话取消排队任务和未完成回执', async () => {
  const q = new AttachmentUploadQueue()
  let called = false
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const a = q.add('a', null, file, '1', async (_, uploading) => { uploading(); await wait; throw Error('late') })
  const b = q.add('a', null, file, '2', async () => { called = true })
  await Promise.resolve()
  const [first] = q.read()
  expect(first.status).toBe('uploading')
  q.retain(() => false)
  expect(first.signal.aborted).toBe(true)
  release()
  await Promise.all([a, b])
  expect(called).toBe(false)
  expect(q.read()).toEqual([])
  expect(uploadFailure('EACCES C:/private')).not.toContain('private')
})
