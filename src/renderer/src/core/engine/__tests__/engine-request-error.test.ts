import { describe, expect, it } from 'vitest'
import { EngineRequestError } from '../client'

describe('EngineRequestError', () => {
  it('extracts structured PluginError errorCode and details while remaining an Error instance', () => {
    const err = new EngineRequestError({
      code: 403,
      message: '此插件尚未获准使用 workspace.read，请在插件权限中开启',
      data: {
        errorCode: 'PLUGIN_PERMISSION',
        details: {
          pluginId: 'demo',
          revision: 2,
          capability: 'workspace.read',
          declared: true,
        },
      },
    })

    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(EngineRequestError)
    expect(err.code).toBe(403)
    expect(err.message).toContain('workspace.read')
    expect(err.errorCode).toBe('PLUGIN_PERMISSION')
    expect(err.details).toEqual({
      pluginId: 'demo',
      revision: 2,
      capability: 'workspace.read',
      declared: true,
    })
  })

  it('gracefully handles null or non-object error data with fallback message', () => {
    const err = new EngineRequestError({ code: 50000, message: '', data: null })
    expect(err.message).toBe('请求失败（code 50000）')
    expect(err.errorCode).toBeUndefined()
    expect(err.details).toBeUndefined()
  })
})
