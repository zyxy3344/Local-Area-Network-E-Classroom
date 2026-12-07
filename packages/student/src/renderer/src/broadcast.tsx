import { useEffect, useRef } from 'react'
import type { JSX } from 'react'

/** 全屏广播接收视图：把教师机推送的 JPEG 帧绘制到画布上 */
export default function BroadcastView(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const latestRef = useRef<Uint8Array | null>(null)
  const paintingRef = useRef(false)
  const pendingRef = useRef(false)
  /** 画面上屏后的回执只报一次，主进程据此打「已显示」日志 */
  const reportedRef = useRef(false)

  useEffect(() => {
    const unsubscribe = window.lanclass.onBroadcastFrame((frame) => {
      latestRef.current = frame.jpeg
      void paint()
    })
    return unsubscribe
  }, [])

  async function paint(): Promise<void> {
    if (paintingRef.current) {
      pendingRef.current = true
      return
    }
    paintingRef.current = true
    try {
      const data = latestRef.current
      const canvas = canvasRef.current
      if (!data || !canvas) return
      const blob = new Blob([data as BlobPart], { type: 'image/jpeg' })
      const bitmap = await createImageBitmap(blob)
      const ctx = canvas.getContext('2d')
      if (ctx) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width
          canvas.height = bitmap.height
        }
        ctx.drawImage(bitmap, 0, 0)
        if (!reportedRef.current) {
          reportedRef.current = true
          window.lanclass.reportBroadcastPainted()
        }
      }
      bitmap.close()
    } catch {
      /* 单帧失败忽略 */
    } finally {
      paintingRef.current = false
      if (pendingRef.current) {
        pendingRef.current = false
        void paint()
      }
    }
  }

  return (
    <div className="broadcast">
      <canvas ref={canvasRef} />
      <div className="broadcast__hint">正在接收教师机画面…</div>
    </div>
  )
}
