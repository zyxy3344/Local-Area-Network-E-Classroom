import { Menu, Tray, nativeImage } from 'electron'
import { join } from 'node:path'
import { currentDir } from './runtime.js'

export interface TrayStatus {
  connected: boolean
  teacherIp: string
  name: string
  studentNo: string
  /** 打包版：退出需要在弹出的窗口里校验教师设置的密码 */
  quitNeedsPassword: boolean
}

export interface TrayCallbacks {
  onShowPanel: () => void
  onReconnect: () => void
  /** 打开日志目录（打包版没有控制台，排障全靠它） */
  onOpenLogs: () => void
  onQuit: () => void
}

/** 运行时生成托盘图标，避免为几张小图引入二进制资源 */
function buildTrayImage(connected: boolean): Electron.NativeImage {
  const size = 16
  const bitmap = Buffer.alloc(size * size * 4)

  // BGRA
  const border = connected ? [47, 129, 247, 255] : [110, 118, 129, 255]
  const screen = connected ? [13, 17, 23, 255] : [22, 27, 34, 255]

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const offset = (y * size + x) * 4
      // 显示器外形：外框 1px，内部留空
      const isBorder =
        (x >= 2 && x <= 13 && y >= 3 && y <= 11 && (x === 2 || x === 13 || y === 3 || y === 11)) ||
        (y === 12 && x >= 5 && x <= 10)
      const color = isBorder ? border : screen
      bitmap[offset] = color[0]
      bitmap[offset + 1] = color[1]
      bitmap[offset + 2] = color[2]
      bitmap[offset + 3] = color[3]
    }
  }

  return nativeImage.createFromBitmap(bitmap, { width: size, height: size })
}

export class TrayController {
  private tray: Tray | null = null
  /** 受控状态（广播 / 锁定）下不给「退出」入口 */
  private protected = false
  private status: TrayStatus = {
    connected: false,
    teacherIp: '',
    name: '',
    studentNo: '',
    quitNeedsPassword: false,
  }

  constructor(private readonly callbacks: TrayCallbacks) {}

  create(): void {
    if (this.tray) return
    this.tray = new Tray(buildTrayImage(this.status.connected))
    this.tray.setToolTip('局域网电子教室 · 学生端')
    this.tray.on('double-click', () => this.callbacks.onShowPanel())
    this.refresh()
  }

  update(patch: Partial<TrayStatus>): void {
    this.status = { ...this.status, ...patch }
    this.refresh()
  }

  /** 受控状态开关：由主进程在广播/锁定时调用 */
  setProtected(value: boolean): void {
    if (this.protected === value) return
    this.protected = value
    this.refresh()
  }

  private refresh(): void {
    if (!this.tray) return
    this.tray.setImage(buildTrayImage(this.status.connected))
    this.tray.setToolTip(
      `局域网电子教室 · 学生端\n${this.status.name}${
        this.status.studentNo ? ` (${this.status.studentNo})` : ''
      }\n${this.status.connected ? `已连接 ${this.status.teacherIp}` : '未连接教师机'}${
        this.protected ? '\n受控中（广播/锁定）' : ''
      }`,
    )
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: this.status.connected ? '已连接教师机' : '未连接教师机',
          enabled: false,
        },
        ...(this.status.teacherIp
          ? [{ label: `教师机 ${this.status.teacherIp}`, enabled: false }]
          : []),
        ...(this.protected ? [{ label: '受控中，无法退出', enabled: false }] : []),
        { type: 'separator' },
        { label: '显示状态面板', click: () => this.callbacks.onShowPanel() },
        { label: '重新连接', click: () => this.callbacks.onReconnect() },
        { label: '打开日志目录', click: () => this.callbacks.onOpenLogs() },
        // 受控期间不给退出入口：有权限的人应该从教师端解除，而不是在本机退出
        ...(this.protected
          ? []
          : ([
              { type: 'separator' },
              {
                label: this.status.quitNeedsPassword ? '退出（需密码）' : '退出',
                click: () => this.callbacks.onQuit(),
              },
            ] as Electron.MenuItemConstructorOptions[])),
      ]),
    )
  }

  destroy(): void {
    this.tray?.destroy()
    this.tray = null
  }
}

export { currentDir }
export const buildIconPath = (name: string): string => join(currentDir, '..', 'build', name)
