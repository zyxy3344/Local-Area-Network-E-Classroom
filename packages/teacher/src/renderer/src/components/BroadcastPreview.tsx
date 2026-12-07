import { useEffect, useRef } from 'react'
import type { JSX } from 'react'
import { broadcastStore } from '../stores/broadcastStore'

/** 教师端广播画面预览 */
export function BroadcastPreview(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const latestRef = useRef<Uint8Array | null>(null)
  const paintingRef = useRef(false)
  const pendingRef = useRef(false)

  useEffect(() => {
    return broadcastStore.subscribe((frame) => {
      latestRef.current = frame.jpeg
      void paint()
    })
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
    <div className="broadcast-preview">
      <div className="broadcast-preview__badge">
        <span className="dot dot--busy" />
        正在广播
      </div>
      <canvas ref={canvasRef} width={640} height={360} />
    </div>
  )
}
