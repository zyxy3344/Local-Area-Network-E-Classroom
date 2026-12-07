import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { ReplayMetaPayload, ReplayStatePayload } from '../../preload/index'
import './replay.css'

function formatTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
}

/**
 * 录像回放窗口。
 *
 * 帧由主进程按录制时的真实时间间隔推过来，这里只负责画到 canvas 上；
 * 进度条拖动时把目标时间发回主进程，由它重新定位并补一帧。
 */
export default function ReplayView(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [meta, setMeta] = useState<ReplayMetaPayload | null>(null)
  const [state, setState] = useState<ReplayStatePayload>({
    playing: false,
    ts: 0,
    index: 0,
    totalFrames: 0,
  })

  useEffect(() => {
    const offFrame = window.lanclass.onReplayFrame((frame) => {
      const canvas = canvasRef.current
      if (!canvas) return
      // 复制一份，避免 Blob 持有 IPC 传输来的缓冲引用
      const bytes = new Uint8Array(frame.jpeg)
      const blob = new Blob([bytes as BlobPart], { type: 'image/jpeg' })
      void createImageBitmap(blob).then((bitmap) => {
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
        bitmap.close()
      })
    })
    const offMeta = window.lanclass.onReplayMeta((next) => setMeta(next))
    const offState = window.lanclass.onReplayState((next) => setState(next))
    // 监听器挂好后再通知主进程，否则首批 meta/帧会丢
    window.lanclass.replayReady()
    return () => {
      offFrame()
      offMeta()
      offState()
    }
  }, [])

  const toggle = useCallback(() => window.lanclass.replayToggle(), [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.code === 'Space') {
        event.preventDefault()
        toggle()
      } else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
        event.preventDefault()
        const delta = event.code === 'ArrowLeft' ? -5000 : 5000
        window.lanclass.replaySeek(Math.max(0, state.ts + delta))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [state.ts, toggle])

  const duration = meta?.durationMs ?? 0

  return (
    <div className="replay">
      <div className="replay__stage">
        <canvas ref={canvasRef} className="replay__canvas" />
      </div>

      <div className="replay__controls">
        <button type="button" className="replay__btn" onClick={toggle}>
          {state.playing ? '暂停' : '播放'}
        </button>

        <span className="replay__time">{formatTime(state.ts)}</span>

        <input
          className="replay__seek"
          type="range"
          min={0}
          max={Math.max(duration, 1)}
          step={50}
          value={Math.min(state.ts, duration)}
          onChange={(event) => window.lanclass.replaySeek(Number(event.target.value))}
        />

        <span className="replay__time replay__time--dim">
          {formatTime(duration)} · {meta?.totalFrames ?? 0} 帧
        </span>
      </div>

      <div className="replay__hint">空格 播放/暂停 · ← → 快退/快进 5 秒</div>
    </div>
  )
}