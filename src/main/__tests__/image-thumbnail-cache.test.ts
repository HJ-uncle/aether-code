import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

let tempUserData = ''

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return tempUserData
      return tempUserData
    }
  },
  BrowserWindow: class {}
}))

import { clearLocalThumbnailCache, getLocalThumbnailCacheStats } from '../image-thumbnail'

beforeEach(async () => {
  tempUserData = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-thumb-cache-test-'))
})

afterEach(async () => {
  await fs.rm(tempUserData, { recursive: true, force: true })
})

test('missing cache directory reports zero and clears safely', async () => {
  expect(await getLocalThumbnailCacheStats()).toEqual({ files: 0, bytes: 0 })
  expect(await clearLocalThumbnailCache()).toEqual({ removedFiles: 0, freedBytes: 0 })
})

test('counts and removes nested thumbnail files while preserving cache root and skipping symlinks', async () => {
  const root = path.join(tempUserData, 'image-thumbnails')
  const shardA = path.join(root, 'ab')
  const shardB = path.join(root, 'cd')
  await fs.mkdir(shardA, { recursive: true })
  await fs.mkdir(shardB, { recursive: true })

  const f1 = path.join(shardA, 'one.v1.thumb')
  const f2 = path.join(shardB, 'two.v1.thumb')
  await fs.writeFile(f1, Buffer.alloc(120, 1))
  await fs.writeFile(f2, Buffer.alloc(380, 2))

  // Place an external file and symlink it into cacheRoot; cleanup must never touch the target.
  const externalFile = path.join(tempUserData, 'keep-original.png')
  await fs.writeFile(externalFile, Buffer.alloc(64, 9))
  const linkPath = path.join(shardA, 'linked.thumb')
  let createdLink = false
  try {
    await fs.symlink(externalFile, linkPath)
    createdLink = true
  } catch {
    // Windows without Developer Mode / admin privilege may reject symlink creation.
  }

  expect(await getLocalThumbnailCacheStats()).toEqual({ files: 2, bytes: 500 })

  const result = await clearLocalThumbnailCache()
  expect(result).toEqual({ removedFiles: 2, freedBytes: 500 })
  expect(await getLocalThumbnailCacheStats()).toEqual({ files: 0, bytes: 0 })

  // Root directory remains usable; external target is untouched.
  expect((await fs.stat(root)).isDirectory()).toBe(true)
  expect((await fs.readFile(externalFile)).byteLength).toBe(64)
  if (!createdLink) {
    await expect(fs.stat(shardA)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await expect(fs.stat(shardB)).rejects.toMatchObject({ code: 'ENOENT' })
})
