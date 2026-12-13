/** Pure fixture/capacity checks for the real Electron + engine media probe. */
import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const load = async () => await import(pathToFileURL(resolve(__dirname, '../scripts/diagnostics/media-session-scale-probe.mjs')).href) as {
  capacityExpectation: (requested: number, persisted: number | null, mounted: number, text: string, mediaNodes?: number) => {    maximum: number
    persistedNodes: number | null
    mountedNodes: number
    passed: boolean
    omitted: number
    omittedImages: number
    omittedMedia: number
    expectedPersistedNodes: number
    expectedOmitted: number
  }
  renderFixtureImage: (index: number, generated?: boolean) => Buffer
  publicationCapacityPlan: (total: number, videos: number, audio: number) => {
    imageNodes: number; mediaNodes: number; images: number; paddingNotes: number
  }
}

test('2000 总节点包含真实音视频，不能错误要求保存 2002 个节点', async () => {
  const { publicationCapacityPlan } = await load()
  expect(publicationCapacityPlan(2000, 1, 1)).toEqual({ imageNodes: 1995, mediaNodes: 2, images: 1596, paddingNotes: 3 })
  expect(publicationCapacityPlan(2000, 0, 0)).toEqual({ imageNodes: 2000, mediaNodes: 0, images: 1600, paddingNotes: 0 })
  expect(() => publicationCapacityPlan(2000, 2000, 0)).toThrow()
})

test('媒体夹具逐张生成不同 SHA，生成图也与输入图不同', async () => {
  const { renderFixtureImage } = await load()
  const images = Array.from({ length: 24 }, (_, i) => renderFixtureImage(i) as Buffer)
  const generated = Array.from({ length: 24 }, (_, i) => renderFixtureImage(i, true) as Buffer)
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  expect(new Set(images.map(digest)).size).toBe(images.length)
  expect(new Set(generated.map(digest)).size).toBe(generated.length)
  expect(new Set([...images, ...generated].map(digest)).size).toBe(images.length + generated.length)
  for (const bytes of [...images, ...generated]) {
    expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG')
    expect(bytes.readUInt32BE(16)).toBe(640)
    expect(bytes.readUInt32BE(20)).toBe(480)
  }
})

test('500/1000/2000 持久节点按 2000 上限验收，DOM 窗口化挂载数单独核对', async () => {
  const { capacityExpectation } = await load()
  for (const requested of [500, 1000]) {
    expect(capacityExpectation(requested, requested, 12, '')).toMatchObject({
      maximum: 2000,
      requestedNodes: requested,
      persistedNodes: requested,
      mountedNodes: 12,
      expectedPersistedNodes: requested,
      expectedOmitted: 0,
      omitted: 0,
      passed: true
    })
    expect(capacityExpectation(requested, 200, 12, '').passed).toBe(false)
    expect(capacityExpectation(requested, requested, requested, '').passed).toBe(true)
    expect(capacityExpectation(requested, requested + 2, 12, '', 2).passed).toBe(true)
    expect(capacityExpectation(requested, requested, requested + 1, '').passed).toBe(false)
    expect(capacityExpectation(requested, requested, 0, '').passed).toBe(false)
    expect(capacityExpectation(requested, requested, 12, '还有 1 张图 暂未放入画布，可在会话中查看。').passed).toBe(false)
  }
  expect(capacityExpectation(2000, null, 12, '').passed).toBe(false)
  expect(capacityExpectation(0, 0, 0, '').passed).toBe(false)
})

test('容量 omitted 分别解析图片与媒体，只认可超出 2000 的真实未落位数', async () => {
  const { capacityExpectation } = await load()
  expect(capacityExpectation(2200, 2000, 8, '还有 200 张图、50 份媒体 暂未放入画布，可在会话中查看。', 50)).toMatchObject({
    persistedNodes: 2000,
    mountedNodes: 8,
    omittedImages: 200,
    omittedMedia: 50,
    omitted: 250,
    expectedPersistedNodes: 2000,
    expectedOmitted: 250,
    expectedOmittedImages: 200,
    expectedOmittedMedia: 50,
    passed: true
  })
  expect(capacityExpectation(2200, 2000, 8, '还有 150 张图、50 份媒体 暂未放入画布，可在会话中查看。', 50).passed).toBe(false)
  expect(capacityExpectation(2200, 2000, 8, '', 50).passed).toBe(false)
  expect(capacityExpectation(2200, 2200, 8, '', 50).passed).toBe(false)
  expect(capacityExpectation(2200, 200, 200, '还有 2000 张图 暂未放入画布，可在会话中查看。', 50).passed).toBe(false)
})
