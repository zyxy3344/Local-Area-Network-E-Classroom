import { join } from 'node:path'
import { BrowserWindow, desktopCapturer, ipcMain, screen, session } from 'electron'
import type { IpcMainEvent } from 'electron'
import type { QualityProfile } from '@lanclass/shared'
import { currentDir } from '../runtime.js'
import { resolvePreloadPath } from '../preloadPath.js'

export interface CapturedJpeg {
  jpeg: Uint8Array
  width: number
  height: number
  timestamp: number
}

interface CaptureCommand {
  width: number
  height: number
  fps: number
  quality: number
  /** 画面里是否带本机鼠标指针；远程接管时置 `never`，由教师端光标即时跟随 */
  cursor: 'always' | 'never'
}

interface CaptureFrameMessage {
  jpeg: ArrayBuffer | Uint8Array
  width: number
  height: number
}

/**
 * 隐藏窗口的 webContents.id -> 采集器，用来把 IPC 消息路由回去
 */
const owners = new Map<number, ScreenCapture>()
let displayMediaHandlerReady = false
let ipcReady = false

function sameCommand(a: CaptureCommand | null, b: CaptureCommand): boolean {
  return (
    a !== null &&
    a.width === b.width &&
    a.height === b.height &&
    a.fps === b.fps &&
    a.quality === b.quality &&
    a.cursor === b.cursor
  )
}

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

/**
 * 学生机屏幕采集（教师端「查看 / 接管」时使用）。
 *
 * 之前用主进程 `desktopCapturer.getSources()` 轮询，每次 400~500 ms，
 * 所以无论要 320×240 还是 1080p 都只有约 2 fps，教师看到的画面又糊又卡。
 *
 * 现在起一个隐藏的渲染进程页面（`capture.html`）：
 *   `getDisplayMedia` 拿持续视频轨 -> `MediaStreamTrackProcessor` 取帧
 *   -> `OffscreenCanvas` 缩放 + 编码 JPEG -> IPC 回主进程
 * 只采主屏，与教师端「查看该机桌面」的预期一致。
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

  get isRunning(): boolean {
    return !this.stopped
  }

  start(profile: QualityProfile, cursor: 'always' | 'never' = 'always'): void {
    const next: CaptureCommand = {
      width: profile.width,
      height: profile.height,
      fps: profile.fps,
      quality: profile.quality,
      cursor,
    }
    // 参数完全一致且管线正常时不重启：重启要重新 getDisplayMedia，
    // 画面会黑 0.3~0.8 秒。学生机重连补发同一条 monitor.request 时尤其明显。
    if (!this.stopped && this.ready && sameCommand(this.command, next)) return
    this.stop()
    this.command = next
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
        `[capture] 监考首帧: ${message.width}x${message.height} -> ${jpeg.length} 字节`,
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
    console.log('[capture] 学生机采集管线就绪（getDisplayMedia + OffscreenCanvas）')
  }

  handleError(message: string): void {
    if (this.stopped) return
    this.ready = false
    this.reportError(new Error(message))
    // 采集失败（屏幕被拔掉、权限被撤）时重来一次，避免画面彻底静默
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
        // 学生机可能接了多块屏：教师端的「查看」看的是主屏
        const primaryId = String(screen.getPrimaryDisplay().id)
        const target =
          sources.find((source) => source.display_id === primaryId) ?? sources[0]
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
    void window.loadFile(join(currentDir, '../renderer/capture.html'))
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