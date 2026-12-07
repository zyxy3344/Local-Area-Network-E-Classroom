import { BrowserWindow } from 'electron'
import { scanRecording, readFrame, type FrameIndex, type RecordingScan } from './library.js'

/**
 * 录像回放窗口。
 *
 * 主进程负责按录制时的真实时间间隔推进帧，渲染层只负责把 JPEG 画出来。
 * 这样回放节奏不受浏览器定时器抖动影响，也不会把整段录像一次性塞进渲染进程内存。
 *
 * 渲染层时间轴不依赖主进程推帧，而是自己按 60fps 走时钟，
 * 主进程仅在关键节点（播放/暂停/跳转）同步状态。
 */
export class ReplayWindow {
  private window: BrowserWindow | null = null
  private file = ''
  private scan: RecordingScan | null = null
  private timer: NodeJS.Timeout | null = null
  private playing = false
  private cursor = 0
  /** 渲染层是否已就绪（收到过 replay:ready） */
  private started = false
  /** 已推送的帧数，用于只打印一次首帧日志 */
  private pushed = 0
  /** 当前播放起点对应的录制时间 */
  private baseTs = 0
  /** 当前播放起点对应的墙上时间 */
  private baseWall = 0

  constructor(
    private readonly preloadPath: string,
    private readonly htmlPath: string,
  ) {}

  get isOpen(): boolean {
    return this.window !== null && !this.window.isDestroyed()
  }

  /** 打开并自动开始播放；失败返回 false */
  open(file: string, title: string): boolean {
    const scan = scanRecording(file)
    if (!scan || scan.frames.length === 0) return false

    this.close()
    this.file = file
    this.scan = scan
    this.cursor = 0
    this.playing = false
    this.started = false
    this.pushed = 0

    const window = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 640,
      minHeight: 480,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#000000',
      title: `录像回放 · ${title}`,
      webPreferences: {
        preload: this.preloadPath,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    this.window = window

    window.on('ready-to-show', () => window.show())
    window.on('closed', () => {
      this.pauseTimer()
      this.window = null
      this.scan = null
      this.file = ''
      this.started = false
    })
    void window.loadFile(this.htmlPath)
    return true
  }

  /**
   * 渲染层挂好监听后通知一声，这时才推元信息、首帧并开始播放。
   *
   * 不能在 `did-finish-load` 里直接推：那时 React 的 effect 还没执行，
   * 监听器尚未注册，首批消息会丢——表现为时长显示 00:00、画面空白。
   */
  handleReady(): void {
    if (this.started || !this.scan) return
    this.started = true
    console.log(
      `[replay] 回放窗口就绪: ${this.scan.frames.length} 帧 / ${this.scan.durationMs} ms / ${this.scan.width}x${this.scan.height}`,
    )
    this.sendMeta()
    this.seekTo(0)
    this.play()
  }

  /* ---------------------------------------------------------------- */
  /* 渲染层指令                                                        */
  /* ---------------------------------------------------------------- */

  toggle(): void {
    if (this.playing) this.pause()
    else this.play()
  }

  play(): void {
    if (!this.scan || this.scan.frames.length === 0) return
    if (this.playing) return
    if (this.cursor >= this.scan.frames.length - 1) {
      // 播放到结尾后再点播放，从头开始
      this.seekTo(0)
    }
    this.playing = true
    const current = this.scan.frames[this.cursor]
    this.baseTs = current.ts
    this.baseWall = Date.now()
    this.pushFrame(current, this.cursor)
    this.sendState()
    this.scheduleNext()
  }

  pause(): void {
    this.playing = false
    this.pauseTimer()
    this.sendState()
  }

  /** 跳转到指定毫秒 */
  seek(ms: number): void {
    this.seekTo(ms)
  }

  /** 关闭窗口（主窗口关闭时一并清理） */
  close(): void {
    this.pauseTimer()
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy()
    }
    this.window = null
    this.scan = null
    this.file = ''
  }

  /* ---------------------------------------------------------------- */
  /* 内部实现                                                          */
  /* ---------------------------------------------------------------- */

  private seekTo(ms: number): void {
    if (!this.scan || this.scan.frames.length === 0) return
    const target = Math.max(0, Math.min(ms, this.scan.durationMs))
    let index = this.scan.frames.findIndex((frame) => frame.ts >= target)
    if (index < 0) index = this.scan.frames.length - 1
    this.cursor = index
    const frame = this.scan.frames[index]
    this.baseTs = frame.ts
    this.baseWall = Date.now()
    this.pushFrame(frame, index)
    this.sendState()
    if (this.playing) {
      this.pauseTimer()
      this.scheduleNext()
    }
  }

  private scheduleNext(): void {
    this.pauseTimer()
    if (!this.playing || !this.scan) return
    if (this.cursor >= this.scan.frames.length - 1) {
      this.playing = false
      this.sendState()
      return
    }
    const next = this.scan.frames[this.cursor + 1]
    const due = this.baseWall + (next.ts - this.baseTs)
    const delay = Math.max(0, due - Date.now())
    this.timer = setTimeout(() => this.tick(), delay)
    this.timer.unref?.()
  }

  private tick(): void {
    if (!this.playing || !this.scan) return
    const elapsed = Date.now() - this.baseWall + this.baseTs
    let last: FrameIndex | null = null
    while (this.cursor + 1 < this.scan.frames.length) {
      const next = this.scan.frames[this.cursor + 1]
      if (next.ts > elapsed + 5) break
      this.cursor += 1
      last = next
    }
    // 落后太多时只补最后一帧，避免一次灌入几十帧把渲染进程压住
    if (last) this.pushFrame(last)
    this.sendState()
    this.scheduleNext()
  }

  private pushFrame(frame: FrameIndex, index = -1): void {
    if (!this.window || this.window.isDestroyed() || !this.file) return
    const jpeg = readFrame(this.file, frame)
    if (!jpeg) return
    this.pushed += 1
    if (this.pushed === 1) console.log('[replay] 首帧已推送')
    this.window.webContents.send('replay:frame', {
      jpeg,
      ts: frame.ts,
      index: index >= 0 ? index : this.cursor,
    })
  }

  private sendMeta(): void {
    if (!this.window || this.window.isDestroyed() || !this.scan) return
    this.window.webContents.send('replay:meta', {
      durationMs: this.scan.durationMs,
      totalFrames: this.scan.frames.length,
      width: this.scan.width,
      height: this.scan.height,
    })
  }

  private sendState(): void {
    if (!this.window || this.window.isDestroyed() || !this.scan) return
    this.window.webContents.send('replay:state', {
      playing: this.playing,
      ts: this.scan.frames[this.cursor]?.ts ?? 0,
      index: this.cursor,
      totalFrames: this.scan.frames.length,
    })
  }

  private pauseTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}