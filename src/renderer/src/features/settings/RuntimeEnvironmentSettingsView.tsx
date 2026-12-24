import { useCallback, useEffect, useState, useSyncExternalStore, type JSX } from 'react'
import type {
  FfmpegInstallProgress,
  LocalToolchainSource,
  LocalToolchainStatus,
  LocalToolchainsSnapshot
} from '@shared/ipc'
import { isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { SettingsContent, SettingsDisclosure, SettingsGroup, SettingsRow } from './SettingsGroup'
import './settings-pages.css'
import './runtime-environment-settings.css'

const SOURCE_LABELS: Record<LocalToolchainSource, string> = {
  env: '环境变量',
  system: '系统全局',
  configured: '指定目录',
  managed: '按需托管',
  bundled: '应用内置',
  missing: '未安装'
}

interface SystemInstallGuide {
  platformLabel: string
  command?: string
  steps: string
}

function getFfmpegSystemGuide(platform: string): SystemInstallGuide {
  const name = platform.toLowerCase()
  if (name.startsWith('win')) {
    return {
      platformLabel: 'Windows',
      command: 'winget install Gyan.FFmpeg',
      steps: '也可由管理员将 FFmpeg 与 FFprobe 安装到所有用户可用的目录（例如 C:\\Program Files\\FFmpeg），并在「编辑系统环境变量 → 系统变量 → Path」中添加其 bin 目录。修改系统 Path 后若未识别，请重启 Aether。'
    }
  }
  if (name.startsWith('darwin') || name.startsWith('mac')) {
    return {
      platformLabel: 'macOS',
      command: 'brew install ffmpeg',
      steps: '或将对应芯片架构（Apple Silicon / Intel）的 ffmpeg 与 ffprobe 放到 /usr/local/bin（或 /opt/homebrew/bin）等系统 PATH 目录。'
    }
  }
  if (name.startsWith('linux')) {
    return {
      platformLabel: 'Linux',
      command: 'sudo apt install ffmpeg',
      steps: '也可使用当前发行版的包管理器（dnf / pacman / apk 等）安装包含 H.264 与 AAC 编码器的 FFmpeg。'
    }
  }
  return {
    platformLabel: '当前系统',
    steps: '请为本机安装包含 ffmpeg 与 ffprobe 的版本并加入系统 PATH，或使用「选择已有目录」指定其所在文件夹。'
  }
}

function toolchainDescription(tool: LocalToolchainStatus): JSX.Element {
  if (!tool.available) {
    return <span>{tool.detail || '未检测到可执行文件'}</span>
  }
  const summary = [tool.version, tool.detail].filter(Boolean).join(' · ')
  return (
    <span className="rt-env__meta">
      {summary ? <span className="rt-env__version">{summary}</span> : null}
      {tool.path ? (
        <span className="rt-env__path" title={tool.path}>
          {tool.path}
        </span>
      ) : null}
    </span>
  )
}

export function RuntimeEnvironmentSettingsView(): JSX.Element {
  const remote = useSyncExternalStore(subscribeEngineSource, () => isRemoteEngine())
  const [snapshot, setSnapshot] = useState<LocalToolchainsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [loadError, setLoadError] = useState('')

  const [installing, setInstalling] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [progress, setProgress] = useState<FfmpegInstallProgress | null>(null)
  const [picking, setPicking] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [actionError, setActionError] = useState('')
  const [restartHint, setRestartHint] = useState(false)

  const inspect = useCallback(async (showFeedback = false): Promise<void> => {
    setChecking(true)
    setLoadError('')
    try {
      const inspectFn = window.aether?.engine?.inspectLocalToolchains
      if (typeof inspectFn !== 'function') {
        setLoadError('桌面端主进程尚未加载运行环境检测接口，请重启 Aether 后重试。')
        return
      }
      const next = await inspectFn()
      setSnapshot(next)
      if (showFeedback) {
        const readyCount = next.tools.filter(t => t.available).length
        toast.info(`已重新检测本机运行环境（${readyCount}/${next.tools.length} 项就绪）`)
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : ''
      if (/No handler registered|not a function/i.test(raw)) {
        setLoadError('桌面端主进程尚未加载最新运行环境检测接口，请重启 Aether 后重试。')
      } else {
        setLoadError(raw || '无法检测本机运行环境。')
      }
    } finally {
      setLoading(false)
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    void inspect(false)
  }, [inspect])

  useEffect(() => {
    return window.aether.engine.onFfmpegInstallProgress((event) => {
      setProgress(event)
      if (event.stage === 'done' || event.stage === 'cancelled' || event.stage === 'error') {
        setCancelling(false)
      }
    })
  }, [])

  const ffmpeg = snapshot?.tools.find(t => t.id === 'ffmpeg')
  const busy = checking || installing || picking || clearing
  const canCancel = installing && !cancelling && (
    progress?.stage === 'starting' ||
    progress?.stage === 'downloading' ||
    progress?.stage === 'extracting' ||
    progress?.stage === 'verifying'
  )

  const handleInstallFfmpeg = useCallback(async (): Promise<void> => {
    setActionError('')
    setInstalling(true)
    setCancelling(false)
    setProgress({ stage: 'starting', message: '准备下载 FFmpeg（含 H.264 / AAC 编码器）…', percent: 0 })
    try {
      const res = await window.aether.engine.installFfmpeg()
      if (res.ok) {
        toast.success(res.message || 'FFmpeg 安装完成')
        setRestartHint(true)
        await inspect(false)
      } else if (res.cancelled) {
        toast.info(res.message || '已取消 FFmpeg 安装')
      } else {
        setActionError(res.message || '安装 FFmpeg 失败。')
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '安装 FFmpeg 失败。')
    } finally {
      setInstalling(false)
      setCancelling(false)
    }
  }, [inspect])

  const handleCancelInstall = useCallback(async (): Promise<void> => {
    setCancelling(true)
    try {
      await window.aether.engine.cancelFfmpegInstall()
    } catch (err) {
      setCancelling(false)
      setActionError(err instanceof Error ? err.message : '取消安装失败。')
    }
  }, [])

  const handlePickDirectory = useCallback(async (): Promise<void> => {
    setActionError('')
    setPicking(true)
    try {
      const res = await window.aether.engine.pickFfmpegDirectory()
      if (res.cancelled) return
      if (res.configured) {
        toast.success(res.message || '已配置本机 FFmpeg 目录')
        setRestartHint(true)
        await inspect(false)
      } else {
        setActionError(res.message || '未能配置所选目录中的 FFmpeg。')
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '选择 FFmpeg 目录失败。')
    } finally {
      setPicking(false)
    }
  }, [inspect])

  const handleClearManaged = useCallback(async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: '移除托管 FFmpeg 配置',
      body: '将删除 Aether 托管目录中的 FFmpeg 文件与自定义路径配置。这不会影响操作系统中已全局安装的 FFmpeg。',
      confirmText: '确认移除',
      danger: true
    })
    if (!confirmed) return
    setActionError('')
    setClearing(true)
    try {
      const res = await window.aether.engine.clearFfmpeg()
      if (res.cleared) {
        toast.success(res.message)
        setRestartHint(true)
        await inspect(false)
      } else {
        toast.info(res.message)
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '移除托管 FFmpeg 配置失败。')
    } finally {
      setClearing(false)
    }
  }, [inspect])

  const guide = getFfmpegSystemGuide(snapshot?.platform || navigator.platform)
  const oneClickSupported = snapshot ? snapshot.ffmpegOneClickSupported : true

  const ffmpegSummary = loading && !snapshot
    ? '正在检测 FFmpeg…'
    : loadError && !snapshot
      ? '尚未获取 FFmpeg 状态，请先解决上方检测失败并点击「重试」。'
      : !ffmpeg
        ? '未获取到 FFmpeg 检测结果，请点击上方「重新检测」。'
        : ffmpeg.available
          ? ffmpeg.source === 'system'
            ? `当前优先使用系统全局版本（${ffmpeg.version ?? '可用'}）`
            : ffmpeg.source === 'env'
              ? `当前使用环境变量指定版本（${ffmpeg.version ?? '可用'}）`
              : ffmpeg.source === 'configured'
                ? `当前使用指定目录版本（${ffmpeg.version ?? '可用'}）`
                : `当前使用 Aether 托管版本（${ffmpeg.version ?? '可用'}）`
          : oneClickSupported
            ? '尚未检测到 FFmpeg，可一键安装到 Aether 托管目录或指定本机已有目录。'
            : guide.platformLabel === 'macOS'
              ? '尚未检测到 FFmpeg；macOS 推荐使用 Homebrew（brew install ffmpeg）安装到系统全局后点击「重新检测」，或点击「选择已有目录」指定已有文件夹。'
              : '尚未检测到 FFmpeg；请按下方指引安装到系统全局后点击「重新检测」，或点击「选择已有目录」指定已有文件夹。'

  return (
    <div className="settings-view settings-view--environment" data-testid="runtime-env-view">
      {remote && (
        <SettingsGroup title="连接范围">
          <SettingsContent>
            <div className="rt-env__notice rt-env__notice--info" role="status">
              <span>当前连接的是远端引擎；下方展示的是本机桌面端的工具链与集成终端环境，不会修改远端主机上的依赖。</span>
            </div>
          </SettingsContent>
        </SettingsGroup>
      )}

      <SettingsGroup
        title="本地工具链"
        footer="启动集成终端与本机引擎时，按「用户系统 PATH 优先 → Aether 内置或按需托管兜底」的顺序装配子进程 PATH，不会修改操作系统全局 PATH。"
      >
        {loading && !snapshot ? (
          <SettingsContent>
            <span className="rt-env__progress-label" role="status">
              <Spinner size={14} /> 正在检测本机运行环境…
            </span>
          </SettingsContent>
        ) : loadError && !snapshot ? (
          <SettingsRow label="环境检测失败" description={<ErrorText message={loadError} />}>
            <button type="button" className="btn" disabled={busy} onClick={() => void inspect(false)}>
              重试
            </button>
          </SettingsRow>
        ) : (
          <>
            {(snapshot?.tools ?? []).map((tool) => (
              <SettingsRow
                key={tool.id}
                label={(
                  <span className="rt-env__label" data-testid={`toolchain-row-${tool.id}`}>
                    <span>{tool.name}</span>
                    <span className={`rt-env__badge rt-env__badge--${tool.source}`}>
                      {SOURCE_LABELS[tool.source]}
                    </span>
                  </span>
                )}
                description={toolchainDescription(tool)}
              >
                <span className={`rt-env__status ${tool.available ? 'rt-env__status--ok' : 'rt-env__status--missing'}`}>
                  <span className="rt-env__dot" aria-hidden="true" />
                  {tool.available ? '已就绪' : '未安装'}
                </span>
              </SettingsRow>
            ))}
            <SettingsRow
              label="重新检测环境"
              description={snapshot ? `本机平台：${snapshot.platform}-${snapshot.arch}` : undefined}
            >
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void inspect(true)}
                data-testid="env-recheck-all"
              >
                {checking ? <Spinner size={12} /> : null}
                {checking ? '检测中…' : '重新检测'}
              </button>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>

      <SettingsGroup
        title="FFmpeg 管理"
        footer={snapshot
          ? `托管目录：${snapshot.managedFfmpegRoot}。安装或变更目录后，新开集成终端立即生效；已运行的本机引擎需重启后，AI 命令方可直接通过 PATH 调用 ffmpeg。`
          : '安装或变更目录后，新开集成终端立即生效；已运行的本机引擎需重启后，AI 命令方可直接通过 PATH 调用 ffmpeg。'}
      >
        {installing ? (
          <SettingsContent>
            <div className="rt-env__progress" data-testid="env-ffmpeg-progress">
              <div className="rt-env__progress-head">
                <span className="rt-env__progress-label" role="status">
                  <Spinner size={13} />
                  <span>{progress?.message || '正在安装 FFmpeg…'}</span>
                </span>
                <div className="rt-env__actions">
                  {typeof progress?.percent === 'number' && <span>{progress.percent}%</span>}
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={!canCancel}
                    onClick={() => void handleCancelInstall()}
                    data-testid="env-ffmpeg-cancel"
                  >
                    {cancelling ? '正在取消…' : '取消安装'}
                  </button>
                </div>
              </div>
              <div
                className="rt-env__progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress?.percent ?? undefined}
              >
                <div
                  className={`rt-env__progress-fill${typeof progress?.percent !== 'number' ? ' is-indeterminate' : ''}`}
                  style={typeof progress?.percent === 'number' ? { width: `${Math.max(4, Math.min(100, progress.percent))}%` } : undefined}
                />
              </div>
            </div>
          </SettingsContent>
        ) : (
          <SettingsRow
            label="FFmpeg 与 FFprobe"
            description={ffmpegSummary}
          >
            <div className="rt-env__actions">
              {oneClickSupported && (
                <button
                  type="button"
                  className={`btn${ffmpeg && !ffmpeg.available ? ' btn--primary' : ''}`}
                  disabled={busy}
                  onClick={() => void handleInstallFfmpeg()}
                  data-testid="env-ffmpeg-install"
                >
                  {ffmpeg?.available ? '安装托管版' : '一键安装 FFmpeg'}
                </button>
              )}
              <button
                type="button"
                className={`btn${!oneClickSupported && ffmpeg && !ffmpeg.available ? ' btn--primary' : ''}`}
                disabled={busy}
                onClick={() => void handlePickDirectory()}
                data-testid="env-ffmpeg-pick"
              >
                {picking ? '校验中…' : '选择已有目录'}
              </button>
              {ffmpeg?.hasManagedConfig && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleClearManaged()}
                  data-testid="env-ffmpeg-clear"
                >
                  {clearing ? '移除中…' : '移除托管配置'}
                </button>
              )}
            </div>
          </SettingsRow>
        )}

        {restartHint && (
          <SettingsContent>
            <div className="rt-env__notice rt-env__notice--info" role="status">
              <span>FFmpeg 配置已更新：新开的集成终端将立即识别；若需在对话中直接让 AI 执行 <code>ffmpeg</code> 命令，请在「设置 → 引擎管理」重启本机引擎。</span>
              <DismissButton onDismiss={() => setRestartHint(false)} />
            </div>
          </SettingsContent>
        )}

        {actionError && (
          <SettingsContent>
            <div className="rt-env__notice rt-env__notice--error" role="alert" data-testid="env-ffmpeg-error">
              <span><ErrorText message={actionError} fallback="FFmpeg 操作失败。" /></span>
              <DismissButton onDismiss={() => setActionError('')} />
            </div>
          </SettingsContent>
        )}

        <SettingsDisclosure
          key={`${snapshot ? 'loaded' : 'loading'}:${!oneClickSupported && Boolean(ffmpeg && !ffmpeg.available)}`}
          defaultOpen={!oneClickSupported && Boolean(ffmpeg && !ffmpeg.available)}
          title={`${guide.platformLabel} 系统全局安装指引`}
          description="如需让操作系统中所有应用共享 FFmpeg，可自行安装到系统全局，Aether 会自动优先使用。"
        >
          <div className="rt-env__guide" data-testid="env-ffmpeg-system-guide">
            {guide.command && (
              <p>
                推荐命令：<code>{guide.command}</code>
              </p>
            )}
            <p>{guide.steps}</p>
            <p>安装完成后点击上方「重新检测」；若仍未识别，可使用「选择已有目录」选中同时包含 ffmpeg 与 ffprobe 的文件夹。</p>
          </div>
        </SettingsDisclosure>
      </SettingsGroup>
    </div>
  )
}
