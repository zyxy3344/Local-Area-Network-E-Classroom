import type { JSX } from 'react'
import type { RecordingEntryPayload } from '../../../preload/index'

interface Props {
  entries: RecordingEntryPayload[]
  loading: boolean
  onPlay: (path: string) => void
  onReveal: (path: string) => void
  onRefresh: () => void
  onClose: () => void
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDate(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => value.toString().padStart(2, '0')
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 录像库：列出本机录下的广播录像，可直接回放或在资源管理器中定位 */
export function RecordsPanel({
  entries,
  loading,
  onPlay,
  onReveal,
  onRefresh,
  onClose,
}: Props): JSX.Element {
  return (
    <div className="modal" role="dialog" aria-modal="true">
      <div className="modal__backdrop" onClick={onClose} />
      <div className="modal__panel records">
        <header className="records__header">
          <div>
            <h2>录像库</h2>
            <p className="records__sub">
              录像保存在本机临时目录，仅用于课后回看，不会上传到任何地方。
            </p>
          </div>
          <div className="records__actions">
            <button type="button" className="btn btn--ghost" onClick={onRefresh}>
              刷新
            </button>
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        {loading ? (
          <div className="records__empty">正在读取…</div>
        ) : entries.length === 0 ? (
          <div className="records__empty">
            还没有录像。广播时点「录制」即可开始，停止广播会自动结束录制。
          </div>
        ) : (
          <ul className="records__list">
            {entries.map((entry) => (
              <li key={entry.path} className="records__item">
                <div className="records__meta">
                  <span className="records__name">{entry.name}</span>
                  <span className="records__detail">
                    {formatDate(entry.modifiedAt)} · {formatDuration(entry.durationMs)} ·{' '}
                    {entry.frames} 帧 · {formatSize(entry.sizeBytes)}
                    {entry.width > 0 ? ` · ${entry.width}×${entry.height}` : ''}
                  </span>
                </div>
                <div className="records__item-actions">
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => onPlay(entry.path)}
                  >
                    回放
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost"
                    onClick={() => onReveal(entry.path)}
                  >
                    定位文件
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}