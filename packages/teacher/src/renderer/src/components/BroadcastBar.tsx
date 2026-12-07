import type { JSX } from 'react'

export type BroadcastPreset = 'grid' | 'detail' | 'high'

interface Props {
  active: boolean
  lockEnabled: boolean
  recording: { active: boolean; durationMs: number }
  sources: { id: string; name: string }[]
  preset: BroadcastPreset
  /** 当前在线学生机数量（不勾选时就是广播目标数） */
  targetCount: number
  /** 左侧勾选的学生机数量；0 表示广播给全部在线 */
  selectedCount: number
  /** 正在进行的广播实际目标数；0 表示全部在线 */
  broadcastTargetCount: number
  /** 广播进行中，勾选结果与当前广播目标不一致 */
  targetDirty: boolean
  onPresetChange: (preset: BroadcastPreset) => void
  onSourceChange: (sourceId: string) => void
  onStart: () => void
  onStop: () => void
  /** 广播进行中把目标换成当前勾选的这一批 */
  onApplyTargets: () => void
  onToggleLock: () => void
  onToggleRecord: () => void
  onOpenLibrary: () => void
}

const PRESET_LABEL: Record<BroadcastPreset, string> = {
  grid: '流畅 320×240',
  detail: '清晰 1280×720',
  high: '高清 1920×1080',
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
}

export function BroadcastBar({
  active,
  lockEnabled,
  recording,
  sources,
  preset,
  targetCount,
  selectedCount,
  broadcastTargetCount,
  targetDirty,
  onPresetChange,
  onSourceChange,
  onStart,
  onStop,
  onApplyTargets,
  onToggleLock,
  onToggleRecord,
  onOpenLibrary,
}: Props): JSX.Element {
  return (
    <div className="broadcast-bar">
      <div className="broadcast-bar__group">
        <label className="broadcast-bar__label">屏幕</label>
        <select
          className="select"
          defaultValue={sources[0]?.id ?? ''}
          disabled={active || sources.length === 0}
          onChange={(event) => onSourceChange(event.target.value)}
        >
          {sources.length === 0 ? <option value="">未检测到屏幕</option> : null}
          {sources.map((source) => (
            <option key={source.id} value={source.id}>
              {source.name}
            </option>
          ))}
        </select>
      </div>

      <div className="broadcast-bar__group">
        <label className="broadcast-bar__label">画质</label>
        <select
          className="select"
          value={preset}
          disabled={active}
          onChange={(event) => onPresetChange(event.target.value as BroadcastPreset)}
        >
          {(Object.keys(PRESET_LABEL) as BroadcastPreset[]).map((key) => (
            <option key={key} value={key}>
              {PRESET_LABEL[key]}
            </option>
          ))}
        </select>
      </div>

      <div className="broadcast-bar__group broadcast-bar__group--grow">
        <label className="broadcast-bar__label">广播目标</label>
        <span className={`broadcast-bar__target${active && targetDirty ? ' is-dirty' : ''}`}>
          {active
            ? broadcastTargetCount > 0
              ? `广播中 ${broadcastTargetCount} 台`
              : '广播中 · 全部在线'
            : selectedCount > 0
              ? `已选 ${selectedCount} 台`
              : `全部在线（${targetCount} 台）`}
        </span>
        {active ? (
          targetDirty ? (
            <>
              <span className="broadcast-bar__hint">
                → 改为{selectedCount > 0 ? `所选 ${selectedCount} 台` : '全部在线'}
              </span>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={onApplyTargets}
                title="把左侧当前勾选结果应用为广播目标，画面不中断"
              >
                应用
              </button>
            </>
          ) : (
            <span className="broadcast-bar__hint">在左侧勾选学生机，可只广播给所选</span>
          )
        ) : (
          <span className="broadcast-bar__hint">不勾选=全部在线；勾选后只发给所选</span>
        )}
      </div>

      <button
        type="button"
        className={`btn ${recording.active ? 'btn--warning' : 'btn--ghost'}`}
        onClick={onToggleRecord}
        disabled={!active}
        title={active ? '录制本次广播（停止广播时自动结束）' : '开始广播后才能录制'}
      >
        {recording.active ? `停止录制 ${formatElapsed(recording.durationMs)}` : '录制'}
      </button>

      <button type="button" className="btn btn--ghost" onClick={onOpenLibrary} title="查看本机录像并回放">
        录像库
      </button>

      <button
        type="button"
        className={`btn ${lockEnabled ? 'btn--danger' : 'btn--ghost'}`}
        onClick={onToggleLock}
        title="锁定学生机桌面并禁用任务管理器"
      >
        {lockEnabled ? '解除考试模式' : '考试模式'}
      </button>

      {active ? (
        <button type="button" className="btn btn--danger" onClick={onStop}>
          停止广播
        </button>
      ) : (
        <button type="button" className="btn btn--primary" onClick={onStart}>
          开始广播
        </button>
      )}
    </div>
  )
}
