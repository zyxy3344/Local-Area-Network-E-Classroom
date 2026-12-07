import { BrowserWindow, desktopCapturer, ipcMain, session } from 'electron'
import type { IpcMainEvent } from 'electron'
import type { QualityProfile } from '@lanclass/shared'
import { rendererEntryPath, resolvePreloadPath } from '../paths.js'

export interface CapturedJpeg {
  jpeg: Uint8Array
  width: number
  height: number
  timestamp: number
}

export interface ScreenSourceInfo {
  id: string
  name: string
}

interface CaptureCommand {
  sourceId: string | null
  width: number
  height: number
  fps: number
  quality: number
}

interface CaptureFrameMessage {
  jpeg: ArrayBuffer | Uint8Array
  width: number
  height: number
}

/** 隐藏窗口的 webContents.id -> 采集器，用来把 IPC 消息路由回去 */
const owners = new Map<number, ScreenCapture>()
/** 当前请求采集的屏幕 id，供 displayMedia 回调读取 */
let requestedSourceId: string | null = null
let displayMediaHandlerReady = false
let ipcReady = false

function ensureIpc(): void {
  if (ipcReady) return
  ipcReady = true
  ipcMain.on('capture:frame', (event: IpcMainEvent, message: CaptureFrameMessage) => {
    owners.get(event.sender.id)?.handleFrame(message)
  })
  ipcMain.on('capture:ready', (event: IpcMainEvent) => {
    owners.get(event.sender.id)?.handleReady()
  })
  ipcMain.on('capture:error', (event: IpcMainEvent, message: string) => {
    owners.get(event.sender.id)?.handleError(message)
  })
}

function sameCommand(a: CaptureCommand | null, b: CaptureCommand): boolean {
  return (
    a !== null &&
    a.sourceId === b.sourceId &&
    a.width === b.width &&
    a.height === b.height &&
    a.fps === b.fps &&
    a.quality === b.quality
  )
}

/**
 * 教师端屏幕采集。
 *
 * 采集不在主进程做：`desktopCapturer.getSources()` 每次调用都要重建缩略图，
 * 实测 400~500 ms/次（即使只要 320×240），也就是最高只能到约 2 fps。
 *
 * 这里改为起一个隐藏的渲染进程页面（`capture.html`）：
 *   `getDisplayMedia` 拿到持续视频轨 -> `MediaStreamTrackProcessor` 取帧
 *   -> `OffscreenCanvas` 缩放 + 编码 JPEG -> IPC 回主进程
 * 实测 1280×720 可稳定 ~29 fps，1080p 编码单帧 ~24 ms。
 *
 * 对外的接口（listSources / start / stop / isRunning）保持不变。
 */
export class ScreenCapture {
  private window: BrowserWindow | null = null
  private command: CaptureCommand | null = null
  private stopped = true
  private loaded = false
  private ready = false
  private restartTimer: NodeJS.Timeout | null = null
  private frameCount = 0
  private errorCount = 0

  constructor(
    private readonly onFrame: (frame: CapturedJpeg) => void,
    private readonly onError?: (err: Error) => void,
  ) {}

  /** 列出可采集的屏幕（界面下拉框用，调用频率很低，慢一点无所谓） */
  async listSources(): Promise<ScreenSourceInfo[]> {
    const sources = await desktopCapturer.getSources({ types: ['screen'] })
    return sources.map((source) => ({ id: source.id, name: source.name }))
  }

  get isRunning(): boolean {
    return !this.stopped
  }

  start(sourceId: string | null, profile: QualityProfile): void {
    const next: CaptureCommand = {
      sourceId,
      width: profile.width,
      height: profile.height,
      fps: profile.fps,
      quality: profile.quality,
    }
    /**
     * 参数完全一致且管线正常时不重启采集。
     *
     * 广播进行中「改目标 / 重复点开始」都会再调一次 start，重启采集意味着
     * 重新 getDisplayMedia + 重新建编码管线，画面会卡 0.3~0.8 秒，
     * 学生端和教师端预览都会闪一下——这完全没必要。
     */
    if (!this.stopped && this.ready && sameCommand(this.command, next)) return
    this.stop()
    this.command = next
    requestedSourceId = sourceId
    this.stopped = false
    this.frameCount = 0
    this.ensureDisplayMediaHandler()
    this.ensureWindow()
    this.sendStart()
  }

  stop(): void {
    this.stopped = true
    this.command = null
    this.ready = false
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send('capture:stop')
    }
  }

  /** 应用退出时彻底销毁隐藏窗口 */
  dispose(): void {
    this.stop()
    owners.clear()
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy()
    }
    this.window = null
    this.loaded = false
  }

  /* ---------------------------------------------------------------- */
  /* IPC 回调（由模块级的 ipcMain 监听转发进来）                        */
  /* ---------------------------------------------------------------- */

  handleFrame(message: CaptureFrameMessage): void {
    if (this.stopped || !this.command) return
    const jpeg =
      message.jpeg instanceof Uint8Array ? message.jpeg : new Uint8Array(message.jpeg)
    this.frameCount += 1
    if (this.frameCount === 1) {
      console.log(
        `[capture] 首帧采集成功: ${message.width}x${message.height} -> ${jpeg.length} 字节`,
      )
    }
    this.onFrame({
      jpeg,
      width: message.width,
      height: message.height,
      timestamp: Date.now(),
    })
  }

  handleReady(): void {
    if (this.ready) return
    this.ready = true
    console.log('[capture] 采集管线就绪（getDisplayMedia + OffscreenCanvas）')
  }

  handleError(message: string): void {
    if (this.stopped) return
    this.ready = false
    this.reportError(new Error(message))
    // 采集失败（比如屏幕被拔掉、权限被撤）时重来一次，避免广播彻底静默
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopped || !this.command) return
      this.window?.webContents.send('capture:stop')
      this.sendStart()
    }, 1000)
    this.restartTimer.unref?.()
  }

  /* ---------------------------------------------------------------- */
  /* 内部实现                                                          */
  /* ---------------------------------------------------------------- */

  private ensureDisplayMediaHandler(): void {
    if (displayMediaHandlerReady) return
    displayMediaHandlerReady = true
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
        })
        if (sources.length === 0) {
          callback({})
          return
        }
        const target =
          (requestedSourceId
            ? sources.find((source) => source.id === requestedSourceId)
            : undefined) ?? sources[0]
        callback({ video: target })
      } catch (err) {
        console.error('[capture] 选择采集源失败:', err instanceof Error ? err.message : err)
        callback({})
      }
    })
  }

  private ensureWindow(): BrowserWindow {
    ensureIpc()
    if (this.window && !this.window.isDestroyed()) return this.window

    const window = new BrowserWindow({
      width: 320,
      height: 240,
      show: false,
      frame: false,
      skipTaskbar: true,
      backgroundColor: '#000000',
      webPreferences: {
        preload: resolvePreloadPath(),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
        // 页面不可见时 Chromium 会节流定时器，编码节拍就乱了
        backgroundThrottling: false,
      },
    })
    this.window = window
    owners.set(window.webContents.id, this)
    const id = window.webContents.id

    window.webContents.once('did-finish-load', () => {
      this.loaded = true
    })
    window.on('closed', () => {
      owners.delete(id)
      this.window = null
      this.loaded = false
      if (!this.stopped) this.reportError(new Error('采集窗口被意外关闭'))
    })
    const entry = rendererEntryPath('capture.html')
    if (entry.startsWith('http')) void window.loadURL(entry)
    else void window.loadFile(entry)
    return window
  }

  private sendStart(): void {
    if (!this.command || !this.window || this.window.isDestroyed()) return
    if (!this.loaded) {
      const window = this.window
      window.webContents.once('did-finish-load', () => this.sendStart())
      return
    }
    this.ready = false
    this.window.webContents.send('capture:start', this.command)
  }

  private reportError(err: Error): void {
    this.errorCount += 1
    if (this.errorCount <= 3) {
      console.error(`[capture] 采集失败 (第 ${this.errorCount} 次): ${err.message}`)
    }
    this.onError?.(err)
  }
}