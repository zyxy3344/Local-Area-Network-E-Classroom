/**
 * 监考画面的轻量发布订阅存储。
 *
 * 30 台机器各自 2fps 回传，如果用 React state 统一管理，
 * 每次任意一帧到达都会让整个网格重渲染。
 * 这里按设备 ID 分开订阅，每台机器只更新自己的画布。
 */
export interface FrameData {
  jpeg: Uint8Array
  /** 学生机屏幕的实际像素宽度 */
  width: number
  /** 学生机屏幕的实际像素高度 */
  height: number
}

export type FrameListener = (frame: FrameData) => void

class FrameStore {
  private readonly listeners = new Map<string, Set<FrameListener>>()
  private readonly frames = new Map<string, FrameData>()

  subscribe(deviceId: string, listener: FrameListener): () => void {
    let set = this.listeners.get(deviceId)
    if (!set) {
      set = new Set()
      this.listeners.set(deviceId, set)
    }
    set.add(listener)
    return () => {
      const current = this.listeners.get(deviceId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(deviceId)
    }
  }

  publish(deviceId: string, frame: FrameData): void {
    this.frames.set(deviceId, frame)
    const set = this.listeners.get(deviceId)
    if (!set) return
    for (const listener of set) {
      try {
        listener(frame)
      } catch {
        /* 单个订阅者出错不影响其他 */
      }
    }
  }

  get(deviceId: string): FrameData | undefined {
    return this.frames.get(deviceId)
  }

  clear(deviceId: string): void {
    this.frames.delete(deviceId)
  }
}

export const frameStore = new FrameStore()
