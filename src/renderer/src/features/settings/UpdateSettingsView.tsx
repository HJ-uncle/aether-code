import { useEffect, useState, type JSX } from 'react'
import type { UpdateSnapshot } from '@shared/updates'
import { Segmented, SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'

function updateStatus({ phase, targetVersion, receivedBytes, totalBytes, error, preferences }: UpdateSnapshot): string {
  const version = targetVersion ?? ''
  switch (phase) {
    case 'disabled': return error || '当前版本未启用在线更新。'
    case 'idle': return '暂无可用更新信息。'
    case 'checking': return '正在检查更新…'
    case 'available': return `发现新版本 ${version}`
    case 'downloading': {
      const progress = totalBytes && totalBytes > 0
        ? `${Math.min(100, Math.floor(receivedBytes / totalBytes * 100))}%`
        : `已下载 ${(receivedBytes / 1048576).toFixed(1)} MiB`
      return `正在下载 ${version} · ${progress}`
    }
    case 'verifying': return `正在验证 ${version}…`
    case 'ready': return `${version} 已就绪。${preferences.installOnExit ? '已启用退出时自动安装。' : ''}重启前请保存工作。${error ?? ''}`
    case 'deferred': return `${version} 暂缓安装。${error ?? '请稍后重试。'}`
    case 'preparing': return `正在准备安装 ${version}…`
    case 'failed': return error || '更新失败，请重新检查。'
  }
}

export function UpdateSettingsView(): JSX.Element {
  const api = window.aether.updates
  const [snapshot, setSnapshot] = useState<UpdateSnapshot>()
  const [pending, setPending] = useState<string>()
  const [failure, setFailure] = useState<string>()

  // Initial reads and long-running commands can resolve after a newer broadcast.
  function accept(next: UpdateSnapshot): void {
    setSnapshot(current => current && current.revision >= next.revision ? current : next)
  }

  useEffect(() => {
    let active = true
    const unsubscribe = api.onChanged(accept)
    void api.getSnapshot().then(next => {
      if (active) accept(next)
    }, () => {
      if (active) setFailure('无法读取更新状态。')
    })
    return () => { active = false; unsubscribe() }
  }, [api])

  async function run(action: string, request: () => Promise<UpdateSnapshot>): Promise<void> {
    setPending(action)
    setFailure(undefined)
    try {
      accept(await request())
    } catch {
      setFailure(`${action}失败，请重试。`)
    } finally {
      setPending(current => current === action ? undefined : current)
    }
  }

  const phase = snapshot?.phase
  const preferences = snapshot?.preferences
  const version = snapshot?.targetVersion
  const locked = !!pending || phase === 'disabled' || phase === 'checking' || phase === 'downloading'
    || phase === 'verifying' || phase === 'preparing'
  const options = [
    ['autoCheck', '自动检查更新'],
    ['autoDownload', '自动下载更新'],
    ['installOnExit', '退出时自动安装']
  ] as const

  return (
    <div className="settings-view">
      <SettingsGroup title="桌面端">
        <SettingsRow
          label={snapshot ? `当前版本 ${snapshot.currentVersion}` : '应用版本'}
          description={<span role="status">{snapshot ? updateStatus(snapshot) : failure ? null : '正在读取版本…'}</span>}
        >
          {!snapshot && failure && <button type="button" className="btn" disabled={!!pending} onClick={() => run('读取状态', api.getSnapshot)}>重试</button>}
          {(phase === 'disabled' || phase === 'idle' || phase === 'failed' || phase === 'checking') && (
            <button type="button" className="btn" disabled={locked} onClick={() => run('检查更新', api.check)}>检查更新</button>
          )}
          {phase === 'available' && <button type="button" className="btn" disabled={locked} onClick={() => run('下载更新', api.download)}>下载更新</button>}
          {(phase === 'downloading' || phase === 'verifying') && (
            <button type="button" className="btn" disabled={pending === '取消下载'} onClick={() => run('取消下载', api.cancelDownload)}>取消下载</button>
          )}
          {(phase === 'ready' || phase === 'deferred') && version && !preferences?.installOnExit && (
            <button type="button" className="btn" disabled={locked} onClick={() => run('安排安装', () => api.install({ mode: 'on-exit', expectedVersion: version }))}>退出时安装</button>
          )}
          {(phase === 'ready' || phase === 'deferred') && version && (
            <button type="button" className="btn" disabled={locked} onClick={() => run('重启安装', () => api.install({ mode: 'restart', expectedVersion: version }))}>重启并安装</button>
          )}
        </SettingsRow>
        {failure && <SettingsRow label={<span role="alert">{failure}</span>} />}
      </SettingsGroup>
      {preferences && phase !== 'disabled' && (
        <SettingsGroup title="更新偏好">
          <SettingsRow label="更新通道" description="测试版可能不稳定。">
            <Segmented
              ariaLabel="更新通道"
              value={preferences.channel}
              options={[{ label: '稳定版', value: 'stable' }, { label: '测试版', value: 'beta' }]}
              disabled={locked}
              onChange={channel => run('切换通道', () => api.configure({ channel }))}
            />
          </SettingsRow>
          {options.map(([key, label]) => (
            <SettingsRow key={key} label={label}>
              <Toggle label={label} checked={preferences[key]} disabled={locked}
                onChange={value => run('保存偏好', () => api.configure({ [key]: value }))} />
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}
    </div>
  )
}
