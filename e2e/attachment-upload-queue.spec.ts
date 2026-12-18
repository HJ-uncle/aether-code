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

test('本地临时繁忙自动恢复，等待期间可取消，绑定变化不重试', async () => {
  const q = new AttachmentUploadQueue(true)
  const calls: string[] = []
  const binding = { expectedRoot: 'scratch', bindingEpoch: 'v1' }
  await q.add('a', null, file, 'first', async (item, uploading) => {
    calls.push(item.path)
    uploading()
    if (calls.length === 1) {
      item.binding = binding
      throw Error('WORKSPACE_LEASE_BUSY')
    }
    expect(item.binding).toBe(binding)
  })
  expect(calls).toEqual(['first', 'first'])
  expect(q.read()).toEqual([])
  const cancel = q.add('a', null, file, 'cancel', async (item, uploading) => {
    calls.push(item.path)
    uploading()
    throw Error('Resource is busy: workspace session')
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(q.read()[0].status).toBe('waiting-workspace')
  q.remove(q.read()[0].id)
  await cancel
  await q.add('a', null, file, 'changed', async item => {
    calls.push(item.path)
    throw Error('WORKSPACE_BINDING_CHANGED')
  })
  expect(calls).toEqual(['first', 'first', 'cancel', 'changed'])
  expect(q.read()[0].error).toContain('工作区已变化')
})

test('本地最多两项并行，逆序完成仍按添加顺序发布，取消排队项不占位置', async () => {
  const q = new AttachmentUploadQueue(true)
  const cards: {attachmentId: string; path: string}[] = []
  const starts: string[] = []
  const releases = new Map<string, () => void>()
  const add = (name: string) => q.add('a', null, file, name, async item => {
    starts.push(name)
    await new Promise<void>(resolve => releases.set(name, resolve))
    const index = q.insertBefore(item, cards)
    cards.splice(index < 0 ? cards.length : index, 0, { attachmentId: item.id, path: name })
  })
  const [first, second, cancelled, last] = ['1', '2', '3', '4'].map(add)
  await Promise.resolve()
  expect(starts).toEqual(['1', '2'])
  q.remove(q.read()[2].id)
  await cancelled
  releases.get('2')!(); await second
  expect(starts).toEqual(['1', '2', '4'])
  releases.get('4')!(); await last
  releases.get('1')!(); await first
  expect(cards.map(card => card.path)).toEqual(['1', '2', '4'])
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
