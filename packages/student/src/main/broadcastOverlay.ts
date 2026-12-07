import { join } from 'node:path'
import { currentDir } from './runtime.js'
import { resolvePreloadPath } from './preloadPath.js'
import { MultiDisplayOverlay } from './overlay/multiDisplay.js'

/**
 * 广播全屏窗口。
 *
 * 教师广播时覆盖**每一块屏幕**显示教师画面。默认阻断本机输入（学生只观看）；
 * 教师接管键鼠时遮罩会临时让位，让注入事件落到真实桌面上。
 */
export class BroadcastOverlay {
  private readonly overlay: MultiDisplayOverlay

  constructor() {
    this.overlay = new MultiDisplayOverlay({
      backgroundColor: '#000000',
      title: '广播接收',
      webPreferences: {
        preload: resolvePreloadPath(),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
      load: (window) => {
        void window.loadFile(join(currentDir, '../renderer/broadcast.html'))
      },
    })
  }

  show(): void {
    this.overlay.show()
    // 可聚焦才挡得住落在窗口里的物理鼠标键盘
    this.overlay.focusPrimary()
  }

  hide(): void {
    this.overlay.hide()
  }

  get isVisible(): boolean {
    return this.overlay.isVisible
  }

  /** 广播画面数据通过 IPC 推给每一块屏的遮罩窗口 */
  pushFrame(jpeg: Uint8Array, width: number, height: number): void {
    this.overlay.each((window) => {
      if (!window.isDestroyed()) window.webContents.send('broadcast:frame', { jpeg, width, height })
    })
  }

  /** 保护期间周期性调用：重新置顶并抢回被系统弹窗夺走的焦点 */
  reassert(): void {
    if (!this.overlay.isVisible) return
    this.overlay.reassert()
    this.overlay.focusPrimary()
  }

  destroy(): void {
    this.overlay.destroy()
  }
}