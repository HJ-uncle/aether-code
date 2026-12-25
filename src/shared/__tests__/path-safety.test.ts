import { describe, expect, it } from 'vitest'
import { normalizeRelativeDotSegments } from '../path-safety'
import { classifyChatImage } from '../../renderer/src/features/conversation/shared/chat-image-source'
import { buildToolImageGallery } from '../../renderer/src/features/conversation/shared/tool-image-gallery'
import { workspaceReferencePath, workspaceTransferRelativePath } from '../../renderer/src/features/workspace/workspace-transfer'
import { findSessionArtifact } from '../../renderer/src/features/artifacts/artifact-utils'
import { sessionDeliveryProse } from '../../renderer/src/features/conversation/delivery-prose'
import { resolveFileTreeReveal } from '../../renderer/src/core/workspace/file-tree-reveal'
import { deliveryFallbackCandidates } from '../delivery-fallback-contract'
import { gitFilePath } from '../../renderer/src/core/git/git-target'

describe('normalizeRelativeDotSegments', () => {
  it('collapses harmless current-directory segments in relative paths', () => {
    expect(normalizeRelativeDotSegments('./.e2e-tmp/shot.png')).toBe('.e2e-tmp/shot.png')
    expect(normalizeRelativeDotSegments('././dir/././shot.png')).toBe('dir/shot.png')
    expect(normalizeRelativeDotSegments('.\\dir\\.\\shot.png')).toBe('dir/shot.png')
    expect(normalizeRelativeDotSegments('dir/./shot.png')).toBe('dir/shot.png')
    expect(normalizeRelativeDotSegments('.hidden/file.png')).toBe('.hidden/file.png')
    expect(normalizeRelativeDotSegments('dir/.hidden.png')).toBe('dir/.hidden.png')
    expect(normalizeRelativeDotSegments('foo.bar/baz.png')).toBe('foo.bar/baz.png')
  })

  it('leaves absolute paths, traversal, empty segments and trailing dots untouched', () => {
    expect(normalizeRelativeDotSegments('../secret.png')).toBe('../secret.png')
    expect(normalizeRelativeDotSegments('./../secret.png')).toBe('../secret.png')
    expect(normalizeRelativeDotSegments('dir/./../secret.png')).toBe('dir/../secret.png')
    expect(normalizeRelativeDotSegments('dir//shot.png')).toBe('dir//shot.png')
    expect(normalizeRelativeDotSegments('dir/.')).toBe('dir/.')
    expect(normalizeRelativeDotSegments('.')).toBe('.')
    expect(normalizeRelativeDotSegments('D:/dev/./shot.png')).toBe('D:/dev/./shot.png')
    expect(normalizeRelativeDotSegments('/abs/./shot.png')).toBe('/abs/./shot.png')
    expect(normalizeRelativeDotSegments('//server/share/./shot.png')).toBe('//server/share/./shot.png')
  })
})

describe('relative dot segment callers', () => {
  it('classifyChatImage accepts internal ./ segments while rejecting traversal and dotful file URLs', () => {
    expect(classifyChatImage('dir/./shot.png')).toEqual({ kind: 'file', path: 'dir/shot.png' })
    expect(classifyChatImage('././dir/./shot.png')).toEqual({ kind: 'file', path: 'dir/shot.png' })
    expect(classifyChatImage('dir\\.\\shot.png')).toEqual({ kind: 'file', path: 'dir/shot.png' })
    expect(classifyChatImage('dir/./../secret.png').kind).toBe('unavailable')
    expect(classifyChatImage('D:/dev/./shot.png').kind).toBe('unavailable')
  })

  it('buildToolImageGallery matches workbench_render paths containing ././ or /./', () => {
    const index = buildToolImageGallery([{
      toolId: 'tool-1',
      toolName: 'workbench_render',
      args: JSON.stringify({ path: '././dir/./deck.pptx', page: 1 }),
      result: {
        images: [{
          src: 'data:image/png;base64,AA==',
          documentPage: {
            sessionId: 'task-1',
            path: 'D:/repo/dir/deck.pptx',
            sha256: 'abc',
            page: 1,
            renderer: 'office',
            pageCount: 2
          }
        }]
      } as never
    }], { source: 1, sessionId: 'task-1' })
    expect(index.groups.size).toBe(1)
    expect([...index.groups.keys()][0]).toContain('document')

    const rejected = buildToolImageGallery([{
      toolId: 'tool-2',
      toolName: 'workbench_render',
      args: JSON.stringify({ path: 'dir/./../deck.pptx', page: 1 }),
      result: {
        images: [{
          src: 'data:image/png;base64,AA==',
          documentPage: {
            sessionId: 'task-1',
            path: 'D:/repo/dir/deck.pptx',
            sha256: 'abc',
            page: 1,
            renderer: 'office',
            pageCount: 2
          }
        }]
      } as never
    }], { source: 1, sessionId: 'task-1' })
    expect([...rejected.groups.keys()][0]).toContain('result')
  })

  it('workspaceReferencePath and workspaceTransferRelativePath normalize relative dot segments safely', () => {
    expect(workspaceReferencePath('D:/repo', '././src/a.ts')).toBe('D:/repo/src/a.ts')
    expect(workspaceTransferRelativePath('D:/repo', 'src/./a.ts')).toBe('src/a.ts')
    expect(() => workspaceTransferRelativePath('D:/repo', './../secret.ts')).toThrow('附件不属于原工作区')
  })

  it('findSessionArtifact matches paths with repeated or internal dot segments', () => {
    const artifact = { id: 'a1', path: 'D:/repo/dir/shot.png', name: 'shot.png', content: null, status: 'ready' as const, createdAt: 1 }
    expect(findSessionArtifact([artifact], '././dir/./shot.png:12:4', 'D:/repo')).toBe(artifact)
  })

  it('sessionDeliveryProse deduplicates bare deliverable lists with ./ prefixes while preserving descriptive links', () => {
    const result = {
      sessionId: 'task-1',
      items: [{
        path: 'D:/repo/docs/report.pdf',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        kind: 'file' as const
      }]
    }
    const stripped = sessionDeliveryProse(
      '- [docs/report.pdf](./docs/report.pdf)\n- [./docs/report.pdf](././docs/./report.pdf)\n',
      result as never,
      { sessionId: 'task-1', workspaceRoot: 'D:/repo' }
    )
    expect(stripped.trim()).toBe('')

    const preserved = sessionDeliveryProse(
      '- [查看报告](./docs/report.pdf)\n',
      result as never,
      { sessionId: 'task-1', workspaceRoot: 'D:/repo' }
    )
    expect(preserved).toContain('查看报告')
  })

  it('resolveFileTreeReveal locates files for relative ././ and /./ requests and rejects traversal', async () => {
    const children = new Map([
      ['D:/repo', [{ path: 'D:/repo/dir', name: 'dir', isDirectory: true, size: 0, mtimeMs: 0 }]],
      ['D:/repo/dir', [{ path: 'D:/repo/dir/shot.png', name: 'shot.png', isDirectory: false, size: 1, mtimeMs: 0 }]]
    ])
    const readChildren = async (dir: string) => children.get(dir) ?? null

    expect(await resolveFileTreeReveal({ root: 'D:/repo', path: '././dir/./shot.png', readChildren })).toEqual({
      path: 'D:/repo/dir/shot.png',
      ancestors: ['D:/repo', 'D:/repo/dir']
    })
    expect(await resolveFileTreeReveal({ root: 'D:/repo', path: '../secret.png', readChildren })).toBeNull()
    expect(await resolveFileTreeReveal({ root: 'D:/repo', path: 'dir/./../shot.png', readChildren })).toBeNull()
    expect(await resolveFileTreeReveal({ root: 'D:/repo', path: 'D:/repo/./shot.png', readChildren })).toBeNull()
  })

  it('deliveryFallbackCandidates normalizes internal ./ segments and deduplicates aliases', () => {
    const candidates = deliveryFallbackCandidates([{
      name: 'deliver_files',
      state: 'error',
      metadata: { code: 'FINAL_DELIVERY_FAILED' },
      result: 'Result file must be a regular file no larger than 32 MiB',
      args: JSON.stringify({ items: [{ path: '././out/./video.mp4' }, { path: 'out/video.mp4' }] })
    }])
    expect(candidates).toEqual([{ path: 'out/video.mp4', reason: 'file-size' }])
  })

  it('gitFilePath normalizes harmless relative dot segments while rejecting traversal and encoded traversal', () => {
    expect(gitFilePath('././src/./app.ts')).toBe('src/app.ts')
    expect(() => gitFilePath('./../secret.ts')).toThrow('Git 文件必须是工作区内相对路径')
    expect(() => gitFilePath('src/./../secret.ts')).toThrow('Git 文件必须是工作区内相对路径')
    expect(() => gitFilePath('%2e%2e/secret.ts')).toThrow('Git 文件必须是工作区内相对路径')
    expect(() => gitFilePath('./')).toThrow('Git 文件必须是工作区内相对路径')
  })
})
