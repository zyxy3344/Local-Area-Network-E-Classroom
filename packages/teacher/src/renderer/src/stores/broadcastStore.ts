/** 广播预览帧的发布订阅存储 */
export type BroadcastListener = (frame: { jpeg: Uint8Array; width: number; height: number }) => void

class BroadcastStore {
  private listener: BroadcastListener | null = null
  private frame: { jpeg: Uint8Array; width: number; height: number } | null = null

  subscribe(listener: BroadcastListener): () => void {
    this.listener = listener
    if (this.frame) listener(this.frame)
    return () => {
      if (this.listener === listener) this.listener = null
    }
  }

  publish(frame: { jpeg: Uint8Array; width: number; height: number }): void {
    this.frame = frame
    this.listener?.(frame)
  }
}

export const broadcastStore = new BroadcastStore()
