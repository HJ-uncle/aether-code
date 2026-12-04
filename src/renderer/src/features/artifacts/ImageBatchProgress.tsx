import type { JSX } from 'react'
import type { ImageBatch } from '@shared/root-run'
import { Spinner } from '@renderer/ui/ui-primitives'

/** Show only what the engine has reported; completed images are already visible in the conversation. */
export function ImageBatchProgress({ batch }: { batch: ImageBatch }): JSX.Element | null {
  const { frames } = batch,
    done = frames.filter((f) => f.state === 'succeeded').length
  if (done === frames.length) return null
  const running = frames.find((f) => f.state === 'running'),
    waiting = frames.filter((f) => f.state === 'queued').length
  const stopped = frames.filter((f) => ['failed', 'cancelled', 'skipped'].includes(f.state))
  return (
    <div
      className="work-image-batch-progress"
      role="status"
      aria-live="polite"
      aria-label="图片生成进度"
    >
      {(running || waiting > 0) && <Spinner size={14} />}
      <span>
        {running
          ? frames.length === 1
            ? '正在生成图片'
            : '正在生成第 ' + running.index + ' 帧'
          : waiting
            ? '等待生成图片'
            : '本次出图已结束'}
        {frames.length > 1 && ' · 已完成 ' + done + ' / ' + frames.length}
      </span>
      {stopped.length > 0 && (
        <span>
          {stopped
            .map(
              (f) =>
                '第 ' +
                f.index +
                ' 帧' +
                (f.state === 'skipped' ? '未执行' : f.state === 'cancelled' ? '已取消' : '生成失败')
            )
            .join('，')}
        </span>
      )}
    </div>
  )
}
