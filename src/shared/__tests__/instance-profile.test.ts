import { describe, expect, it } from 'vitest'
import { parseLaunchInstance } from '../instance-profile'

describe('parseLaunchInstance', () => {
  it('keeps default profile for packaged launches without flags', () => {
    expect(parseLaunchInstance(['aether-code.exe'], 'abc', { isPackaged: true })).toEqual({
      mode: 'default',
      id: null
    })
  })

  it('forces isolated dev profile for unpackaged launches without explicit instance or user-data-dir', () => {
    expect(parseLaunchInstance(['electron.exe', 'out/main/index.js'], 'abc', { isPackaged: false })).toEqual({
      mode: 'named',
      id: 'dev'
    })
  })

  it('preserves default profile root when unpackaged launch explicitly passes --user-data-dir', () => {
    expect(
      parseLaunchInstance(['electron.exe', 'out/main/index.js', '--user-data-dir=/tmp/e2e'], 'abc', { isPackaged: false })
    ).toEqual({
      mode: 'default',
      id: null
    })
    expect(
      parseLaunchInstance(['electron.exe', 'out/main/index.js', '--user-data-dir', '/tmp/e2e'], 'abc', { isPackaged: false })
    ).toEqual({
      mode: 'default',
      id: null
    })
  })

  it('honors explicit --new-instance and --aether-instance in unpackaged launches', () => {
    expect(
      parseLaunchInstance(['electron.exe', '--new-instance'], 'nonce1', { isPackaged: false })
    ).toEqual({
      mode: 'new',
      id: 'instance-nonce1'
    })
    expect(
      parseLaunchInstance(['electron.exe', '--aether-instance=preview-2'], 'nonce1', { isPackaged: false })
    ).toEqual({
      mode: 'named',
      id: 'preview-2'
    })
  })

  it('rejects invalid --aether-instance values', () => {
    expect(() =>
      parseLaunchInstance(['electron.exe', '--aether-instance=../escape'], 'nonce1', { isPackaged: false })
    ).toThrow('无效的引擎实例标识')
  })
})
