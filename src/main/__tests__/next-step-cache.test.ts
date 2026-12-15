import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NextStepCacheStore } from '../next-step-cache'

const tempDirs: string[] = []

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-next-step-cache-'))
  tempDirs.push(dir)
  return path.join(dir, 'next-step-recommendations.db')
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('NextStepCacheStore', () => {
  it('写入后可跨实例读取，且同一会话生成新建议时直接覆盖不保留历史', () => {
    const dbPath = createTempDbPath()
    const store1 = new NextStepCacheStore(dbPath, 1)
    const item1 = { id: '1', label: '方案一', userMessage: '按方案一执行' }
    const item2 = { id: '2', label: '方案二', userMessage: '按方案二执行' }

    store1.write({ engineScope: 'local:work', sessionId: 's-1', answerKey: 'ans-1' }, [item1])
    expect(store1.read({ engineScope: 'local:work', sessionId: 's-1', answerKey: 'ans-1' })).toEqual({
      hit: true,
      status: 'active',
      items: [item1]
    })

    // 同一会话写入新轮次建议：直接覆盖旧记录
    store1.write({ engineScope: 'local:work', sessionId: 's-1', answerKey: 'ans-2' }, [item2])
    expect(store1.read({ engineScope: 'local:work', sessionId: 's-1', answerKey: 'ans-1' })).toEqual({
      hit: false
    })
    store1.close()

    // 模拟重启应用后重新打开数据库
    const store2 = new NextStepCacheStore(dbPath, 1)
    expect(store2.read({ engineScope: 'local:work', sessionId: 's-1', answerKey: 'ans-2' })).toEqual({
      hit: true,
      status: 'active',
      items: [item2]
    })
    store2.close()
  })

  it('失效墓碑命中后返回 invalidated 且不重新生成，删除会话后彻底清理', () => {
    const dbPath = createTempDbPath()
    const store = new NextStepCacheStore(dbPath, 1)
    const target = { engineScope: 'local:work', sessionId: 's-2', answerKey: 'ans-1' }

    store.write(target, [{ id: '1', label: '继续', userMessage: '继续完善' }])
    store.invalidate(target)
    expect(store.read(target)).toEqual({
      hit: true,
      status: 'invalidated',
      items: []
    })

    store.deleteSession('local:work', 's-2')
    expect(store.read(target)).toEqual({ hit: false })
    store.close()
  })

  it('空结果按 generation_version 判定是否命中，升级版本后允许重算', () => {
    const dbPath = createTempDbPath()
    const target = { engineScope: 'local:work', sessionId: 's-3', answerKey: 'ans-empty' }

    const v1 = new NextStepCacheStore(dbPath, 1)
    v1.write(target, [])
    expect(v1.read(target)).toEqual({ hit: true, status: 'active', items: [] })
    v1.close()

    const v2 = new NextStepCacheStore(dbPath, 2)
    expect(v2.read(target)).toEqual({ hit: false })
    v2.close()
  })
})
