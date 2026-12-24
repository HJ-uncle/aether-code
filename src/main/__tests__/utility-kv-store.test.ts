import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { MessageChannel as NodeMessageChannel } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  attachBackgroundUtilityRuntime,
  type UtilityParentPort,
  type UtilityParentPortEvent
} from '../utility/background-utility'
import { UtilityKvStore } from '../utility/kv-store'
import type { MainToUtilityMessage, UtilityToMainMessage } from '../utility/protocol'

class FakeParentPort extends EventEmitter implements UtilityParentPort {
  readonly sentToMain: UtilityToMainMessage[] = []

  postMessage(message: UtilityToMainMessage): void {
    this.sentToMain.push(message)
    this.emit('to-main', message)
  }

  sendFromMain(data: MainToUtilityMessage, ports?: UtilityParentPortEvent['ports']): void {
    this.emit('message', { data, ports })
  }
}

const fixtureBase = resolve('.e2e-tmp', 'utility-kv-store')
const tempDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

async function createTempDir(): Promise<string> {
  await mkdir(fixtureBase, { recursive: true })
  const dir = await mkdtemp(join(fixtureBase, 'profile-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (dirname(dir) !== fixtureBase) throw new Error('Invalid KV fixture directory')
    await rm(dir, { recursive: true, force: true })
  }
})

describe('P1 Stage 3: UtilityKvStore off-thread persistence', () => {
  it('coalesces rapid writes per key, persists atomically without leftover tmp files, and survives reload', async () => {
    const dir = await createTempDir()
    const store = new UtilityKvStore({ baseDir: dir, debounceMs: 40 })

    for (let i = 0; i < 20; i++) {
      store.set('aether:work:sessions:local', {
        activeTaskId: `task-${i}`,
        tasks: [{ id: `task-${i}`, draft: `draft-${i}` }]
      })
    }
    store.set('aether:chatDrafts:local', { s1: { text: 'hello', revision: 1 } })
    await store.flush()

    const files = await readdir(dir)
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false)
    expect(files.filter((f) => f.endsWith('.json')).length).toBe(2)

    // Corrupted files must be isolated and never block reading healthy keys.
    await writeFile(join(dir, 'corrupted.json'), '{not-valid-json', 'utf8')

    const reloaded = new UtilityKvStore({ baseDir: dir, debounceMs: 40 })
    const all = await reloaded.getAll()
    expect(all['aether:work:sessions:local']).toEqual({
      activeTaskId: 'task-19',
      tasks: [{ id: 'task-19', draft: 'draft-19' }]
    })
    expect(all['aether:chatDrafts:local']).toEqual({
      s1: { text: 'hello', revision: 1 }
    })

    // Deleting removes the key from disk cleanly.
    reloaded.delete('aether:chatDrafts:local')
    await reloaded.flush()
    const afterDelete = await new UtilityKvStore({ baseDir: dir }).getAll()
    expect(afterDelete['aether:chatDrafts:local']).toBeUndefined()
    expect(afterDelete['aether:work:sessions:local']).toBeDefined()
  })

  it('commits a pending session list before acknowledging shutdown without a separate flush', async () => {
    const dir = await createTempDir()
    const parent = new FakeParentPort()
    const onShutdown = vi.fn()
    const runtime = attachBackgroundUtilityRuntime(parent, { kvDebounceMs: 60_000, onShutdown })
    const channel = new NodeMessageChannel()
    cleanupFns.push(() => { channel.port1.close(); channel.port2.close(); runtime.dispose() })
    parent.sendFromMain({ type: 'kv-init', baseDir: dir })
    parent.sendFromMain({ type: 'attach-client', clientId: 301 }, [channel.port2])
    const key = 'aether.work.state.v1:fixture', value = { tasks: [{ id: 'recent' }] }
    channel.port1.postMessage({ type: 'kv-set', key, value })
    // loadAll reads the in-memory overlay. It must not be mistaken for a durable write.
    await vi.waitFor(() => {
      parent.sendFromMain({ type: 'kv-get-all', requestId: 'adopt' })
      expect(parent.sentToMain).toContainEqual({ type: 'kv-get-all-result', requestId: 'adopt', entries: { [key]: value } })
    })
    expect(await readdir(dir)).toEqual([])
    parent.sendFromMain({ type: 'shutdown' })
    await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledOnce())
    expect(await new UtilityKvStore({ baseDir: dir }).getAll()).toEqual({ [key]: value })
  })

  it('accepts kv-set/kv-delete/kv-flush directly over renderer MessagePort and serves kv-get-all to main', async () => {
    const dir = await createTempDir()
    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort, {
      kvDebounceMs: 30
    })
    cleanupFns.push(() => runtime.dispose())

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    parentPort.sendFromMain({ type: 'kv-init', baseDir: dir })
    parentPort.sendFromMain({ type: 'attach-client', clientId: 201 }, [channel.port2])

    // Renderer sends raw JS objects directly over MessagePort (no main-thread JSON.stringify).
    channel.port1.postMessage({
      type: 'kv-set',
      key: 'aether:sessionMeta:local',
      value: { s1: { name: '长会话压测', pinned: true } }
    })
    channel.port1.postMessage({
      type: 'kv-set',
      key: 'aether:temp',
      value: { obsolete: true }
    })
    channel.port1.postMessage({ type: 'kv-delete', key: 'aether:temp' })

    // Give MessagePort delivery a tick, then request main-side flush + get-all.
    await new Promise((r) => setTimeout(r, 40))
    parentPort.sendFromMain({ type: 'kv-flush', requestId: 'flush-1' })
    await vi.waitFor(() => {
      expect(
        parentPort.sentToMain.some(
          (m) => m.type === 'kv-flush-result' && m.requestId === 'flush-1' && m.ok
        )
      ).toBe(true)
    })

    parentPort.sendFromMain({ type: 'kv-get-all', requestId: 'get-1' })
    await vi.waitFor(() => {
      expect(
        parentPort.sentToMain.some((m) => m.type === 'kv-get-all-result' && m.requestId === 'get-1')
      ).toBe(true)
    })

    const resultMsg = parentPort.sentToMain.find(
      (m) => m.type === 'kv-get-all-result' && m.requestId === 'get-1'
    )
    expect(resultMsg && resultMsg.type === 'kv-get-all-result' ? resultMsg.entries : null).toEqual({
      'aether:sessionMeta:local': { s1: { name: '长会话压测', pinned: true } }
    })
  })
})
