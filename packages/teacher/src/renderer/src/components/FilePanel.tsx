import { useCallback, useState } from 'react'
import type { JSX } from 'react'
import type { FileHubSnapshot } from '@lanclass/shared'

interface Props {
  snapshot: FileHubSnapshot
  /** 侧边栏已选中的学生机；为空表示所有在线学生机 */
  selected: string[]
  onlineCount: number
  onShare: (
    paths: string[],
    title: string,
    targets: string[],
  ) => Promise<{ ok: boolean; reason?: string; sent: number }>
  onStartHomework: (
    title: string,
    targets: string[],
  ) => Promise<{ ok: boolean; reason?: string; sent: number }>
  onStopHomework: () => Promise<void>
  onReveal: (dir: string) => void
  onClose: () => void
  onToast: (message: string) => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => value.toString().padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 文件分发与作业收集面板（M4） */
export function FilePanel({
  snapshot,
  selected,
  onlineCount,
  onShare,
  onStartHomework,
  onStopHomework,
  onReveal,
  onClose,
  onToast,
}: Props): JSX.Element {
  const [paths, setPaths] = useState<string[]>([])
  const [shareTitle, setShareTitle] = useState('')
  const [homeworkTitle, setHomeworkTitle] = useState('')
  const [busy, setBusy] = useState(false)

  const targets = selected
  const targetLabel = targets.length > 0 ? `已选 ${targets.length} 台` : `所有在线学生机（${onlineCount} 台）`

  const pickFiles = useCallback(() => {
    void window.lanclass.pickFiles().then((list) => {
      if (list.length > 0) setPaths(list)
    })
  }, [])

  const share = useCallback(() => {
    if (busy) return
    setBusy(true)
    void onShare(paths, shareTitle, targets)
      .then((result) => {
        if (result.ok) {
          onToast(`已开始分发，目标 ${result.sent} 台`)
          setPaths([])
          setShareTitle('')
        } else {
          onToast(`分发失败：${result.reason ?? '未知错误'}`)
        }
      })
      .finally(() => setBusy(false))
  }, [busy, paths, shareTitle, targets, onShare, onToast])

  const startHomework = useCallback(() => {
    if (busy) return
    setBusy(true)
    void onStartHomework(homeworkTitle, targets)
      .then((result) => {
        if (result.ok) {
          onToast(`已开始收集作业，目标 ${result.sent} 台`)
          setHomeworkTitle('')
        } else {
          onToast(`无法开始收集：${result.reason ?? '未知错误'}`)
        }
      })
      .finally(() => setBusy(false))
  }, [busy, homeworkTitle, targets, onStartHomework, onToast])

  const stopHomework = useCallback(() => {
    if (busy) return
    setBusy(true)
    void onStopHomework().finally(() => setBusy(false))
  }, [busy, onStopHomework])

  const collection = snapshot.collection

  return (
    <div className="modal">
      <div className="modal__backdrop" onClick={onClose} />
      <div className="modal__panel files">
        <header className="records__header">
          <div>
            <h2>文件分发与作业收集</h2>
            <p className="records__sub">
              走教师机 7001 端口的局域网直传，不经过互联网；文件大小不影响课堂控制。
            </p>
          </div>
          <div className="records__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        <div className="files__body">
          <section className="files__block">
            <h3>分发文件</h3>
            <div className="files__row">
              <input
                className="lock-settings__input"
                placeholder="批次名称（可选，默认按时间命名）"
                value={shareTitle}
                onChange={(event) => setShareTitle(event.target.value)}
              />
              <button type="button" className="btn" onClick={pickFiles} disabled={busy}>
                选择文件…
              </button>
            </div>

            {paths.length === 0 ? (
              <p className="records__empty files__empty">还没有选择文件</p>
            ) : (
              <ul className="files__picked">
                {paths.map((path) => (
                  <li key={path} title={path}>
                    {path.split(/[\\/]/).pop()}
                  </li>
                ))}
              </ul>
            )}

            <div className="files__footer">
              <span className="files__targets">目标：{targetLabel}</span>
              <button
                type="button"
                className="btn btn--primary"
                onClick={share}
                disabled={busy || paths.length === 0}
              >
                开始分发
              </button>
            </div>

            {snapshot.share ? (
              <div className="files__progress">
                <div className="files__progress-head">
                  <strong>{snapshot.share.title}</strong>
                  <span>
                    {snapshot.share.done.length}/{snapshot.share.targets.length} 台完成 ·{' '}
                    {snapshot.share.fileCount} 个文件 / {formatSize(snapshot.share.totalBytes)}
                  </span>
                </div>
                {snapshot.share.failed.length > 0 ? (
                  <p className="files__failed">失败 {snapshot.share.failed.length} 台</p>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className="files__block">
            <h3>收集作业</h3>
            <div className="files__row">
              <input
                className="lock-settings__input"
                placeholder="作业名称（例如 第3周作业）"
                value={homeworkTitle}
                onChange={(event) => setHomeworkTitle(event.target.value)}
                disabled={collection?.active === true}
              />
              {collection?.active ? (
                <button type="button" className="btn btn--danger" onClick={stopHomework} disabled={busy}>
                  结束收集
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={startHomework}
                  disabled={busy}
                >
                  开始收集
                </button>
              )}
            </div>
            <p className="files__targets">目标：{targetLabel}</p>

            {collection ? (
              <div className="files__collection">
                <div className="files__progress-head">
                  <strong>
                    {collection.title}
                    {collection.active ? ' · 收集中' : ' · 已结束'}
                  </strong>
                  <span>{collection.submissions.length} 份提交</span>
                </div>
                <div className="files__dir">
                  <span title={collection.dir}>{collection.dir}</span>
                  <button type="button" className="link" onClick={() => onReveal(collection.dir)}>
                    打开目录
                  </button>
                </div>
                {collection.submissions.length === 0 ? (
                  <p className="records__empty files__empty">还没有学生提交</p>
                ) : (
                  <ul className="files__submissions">
                    {collection.submissions.map((item) => (
                      <li key={`${item.deviceId}-${item.fileName}-${item.receivedAt}`}>
                        <span className="files__student">{item.label}</span>
                        <span className="files__file" title={item.fileName}>
                          {item.fileName}
                        </span>
                        <span className="files__meta">
                          {formatSize(item.size)} · {formatTime(item.receivedAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <p className="records__empty files__empty">
                尚未开始。开始后学生端面板会出现「选择文件并提交」。
              </p>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}