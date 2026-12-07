import { BrowserWindow, screen, type Display, type WebPreferences } from 'electron'

/**
 * 多显示器全屏遮罩。
 *
 * 广播遮罩和锁定遮罩都要覆盖**每一块屏幕**——只做主屏的话，双屏机器把鼠标
 * 挪到副屏就能继续操作。这里统一管理「每块屏一个无边框置顶窗口」。
 *
 * 显示器热插拔时自动增删窗口，窗口尺寸跟随 `display.bounds`。
 *
 * 注意：`screen` 模块在 app ready 之前不可用，所以显示器事件是**首次显示时**
 * 才注册的（构造这个类的时候主进程可能还没 ready）。
 */
export interface MultiDisplayOverlayOptions {
  backgroundColor?: string
  title?: string
  webPreferences: WebPreferences
  /** 每个新窗口创建后调用，用来加载页面、绑定事件 */
  load: (window: BrowserWindow, display: Display) => void
  /** 显示器变化后调用，用来通知新窗口当前状态（如锁定文案） */
  onDisplayChange?: () => void
}

export class MultiDisplayOverlay {
  private readonly windows = new Map<number, BrowserWindow>()
  private started = false
  private attached = false
  private readonly onDisplayChange = (): void => {
    if (!this.started) return
    this.ensure()
    this.options.onDisplayChange?.()
  }

  constructor(private readonly options: MultiDisplayOverlayOptions) {}

  /** 首次显示时才注册显示器监听，避开 app ready 之前的限制 */
  private attach(): void {
    if (this.attached) return
    this.attached = true
    screen.on('display-added', this.onDisplayChange)
    screen.on('display-removed', this.onDisplayChange)
    screen.on('display-metrics-changed', this.onDisplayChange)
  }

  /** 是否至少有一块屏的遮罩可见 */
  get isVisible(): boolean {
    for (const window of this.windows.values()) {
      if (!window.isDestroyed() && window.isVisible()) return true
    }
    return false
  }

  list(): BrowserWindow[] {
    return [...this.windows.values()].filter((window) => !window.isDestroyed())
  }

  /** 补齐缺失的窗口，移除已拔掉的显示器窗口 */
  ensure(): void {
    this.attach()
    const displays = screen.getAllDisplays()
    const alive = new Set(displays.map((display) => display.id))

    for (const [id, window] of this.windows) {
      if (!alive.has(id) || window.isDestroyed()) {
        if (!window.isDestroyed()) window.destroy()
        this.windows.delete(id)
      }
    }

    for (const display of displays) {
      const existing = this.windows.get(display.id)
      if (existing && !existing.isDestroyed()) {
        existing.setBounds(display.bounds)
        continue
      }
      this.windows.set(display.id, this.createWindow(display))
    }
  }

  private createWindow(display: Display): BrowserWindow {
    const window = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      backgroundColor: this.options.backgroundColor ?? '#000000',
      title: this.options.title ?? '',
      webPreferences: this.options.webPreferences,
    })

    window.setAlwaysOnTop(true, 'screen-saver')
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    window.on('closed', () => {
      // 只有当前映射还是这个窗口时才删，避免热插拔重建时误删新窗口
      if (this.windows.get(display.id) === window) this.windows.delete(display.id)
    })
    this.options.load(window, display)
    return window
  }

  show(): void {
    this.started = true
    this.ensure()
    for (const window of this.list()) {
      window.show()
    }
  }

  hide(): void {
    for (const window of this.list()) {
      window.hide()
    }
  }

  /** 保护期间周期性调用：重新置顶并把被抢走的窗口显示回来 */
  reassert(): void {
    if (!this.started) return
    this.ensure()
    for (const window of this.list()) {
      if (!window.isVisible()) window.show()
      window.setAlwaysOnTop(true, 'screen-saver')
      window.moveTop()
    }
  }

  /** 把焦点放到主屏遮罩上，吞掉落在其它窗口的物理输入 */
  focusPrimary(): void {
    const primaryId = screen.getPrimaryDisplay().id
    const primary = this.windows.get(primaryId)
    if (primary && !primary.isDestroyed() && primary.isVisible()) {
      primary.focus()
      return
    }
    const first = this.list()[0]
    first?.focus()
  }

  each(callback: (window: BrowserWindow) => void): void {
    for (const window of this.list()) callback(window)
  }

  destroy(): void {
    this.started = false
    if (this.attached) {
      this.attached = false
      screen.off('display-added', this.onDisplayChange)
      screen.off('display-removed', this.onDisplayChange)
      screen.off('display-metrics-changed', this.onDisplayChange)
    }
    for (const window of this.list()) window.destroy()
    this.windows.clear()
  }
}